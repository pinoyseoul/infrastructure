import { createHash } from 'node:crypto';

import { fetchFacetsForScope } from 'server/facets';
import {
	Collection,
	CollectionAttribution,
	CollectionPub,
	Community,
	Export,
	includeUserModel,
	Pub,
	PubAttribution,
	Release,
	WorkerTask,
} from 'server/models';
import { getPrimaryCollection } from 'utils/collections/primary';
import { licenseDetailsByKind, renderLicenseForPub } from 'utils/licenses';
import { normalizeOrcid } from 'utils/orcid';
import { getBestDownloadUrl } from 'utils/pub/downloads';
import { getPubPublishedDate } from 'utils/pub/pubDates';

export type ObraaSyncOutcome = {
	pid?: string;
	status: 'created' | 'updated' | 'unchanged' | 'dry-run' | 'skipped' | 'failed';
	reason?: string;
	httpStatus?: number;
	sha256?: string | null;
};

type ObraaConfig = {
	apiUrl: string;
	apiToken: string;
	tdmReservation: boolean;
	aiDisclosure: 'none' | 'editorial_assist' | 'computational_tool' | 'synthetic';
	timeoutMs: number;
};

const ARK_REGEX = /^ark:\/?\d+\/[a-zA-Z0-9_.\-/]+$/i;
const DOI_REGEX = /^10\.\d{4,9}\/[-._;()/:a-zA-Z0-9]+$/i;
const HANDLE_REGEX = /^hdl:[^\s]+$/i;

const MAX_RETRIES = 2;
const MAX_RETRY_AFTER_MS = 10_000;
const MAX_PDF_BYTES = 250 * 1024 * 1024; // 250 MB safety cap

const getConfig = (): ObraaConfig => {
	const rawUrl = (process.env.OBRAA_API_URL || 'https://dx.obraa.org').trim().replace(/\/+$/, '');
	const apiToken = (process.env.OBRAA_API_TOKEN || '').trim();
	const rawTdm = (process.env.OBRAA_TDM_RESERVATION ?? 'true').trim().toLowerCase();
	const tdmReservation = rawTdm !== 'false' && rawTdm !== '0';
	const rawDisclosure = (process.env.OBRAA_AI_DISCLOSURE || 'none').trim();
	const validDisclosures = ['none', 'editorial_assist', 'computational_tool', 'synthetic'] as const;
	const aiDisclosure = (validDisclosures as readonly string[]).includes(rawDisclosure)
		? (rawDisclosure as ObraaConfig['aiDisclosure'])
		: 'none';
	const parsedTimeout = Number.parseInt(process.env.OBRAA_TIMEOUT_MS || '6000', 10);
	const timeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : 6000;
	return { apiUrl: rawUrl, apiToken, tdmReservation, aiDisclosure, timeoutMs };
};

export const isObraaConfigured = (): boolean => Boolean(getConfig().apiToken);

export const maskToken = (token: string): string => {
	if (!token || token.length <= 8) return '***';
	return `${token.slice(0, 11)}***${token.slice(-4)}`;
};

export const normalizeSupportedPid = (raw?: string | null): string | null => {
	if (!raw) return null;
	let trimmed = String(raw).trim();
	if (!trimmed) return null;

	// Strip resolver URL prefixes if an external identifier was stored as a resolver URL
	trimmed = trimmed
		.replace(/^https?:\/\/(dx\.)?doi\.org\//i, '')
		.replace(/^doi:\s*/i, '')
		.replace(/^https?:\/\/n2t\.net\//i, '')
		.replace(/^https?:\/\/hdl\.handle\.net\//i, 'hdl:')
		.trim();

	if (ARK_REGEX.test(trimmed)) {
		return trimmed.replace(/^ark:\//i, 'ark:').toLowerCase();
	}
	if (DOI_REGEX.test(trimmed)) {
		return trimmed;
	}
	if (HANDLE_REGEX.test(trimmed)) {
		return trimmed;
	}
	return null;
};

const isPublicHttpUrl = (rawUrl: string): boolean => {
	try {
		const parsed = new URL(rawUrl);
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
			return false;
		}
		const host = parsed.hostname.toLowerCase();
		if (
			host === 'localhost' ||
			host === '::1' ||
			host === '[::1]' ||
			host.endsWith('.local') ||
			host.endsWith('.internal') ||
			/^127\./.test(host) ||
			/^10\./.test(host) ||
			/^192\.168\./.test(host) ||
			/^172\.(1[6-9]|2\d|3[01])\./.test(host)
		) {
			return false;
		}
		return true;
	} catch {
		return false;
	}
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const stripHtml = (text?: string | null): string | undefined => {
	if (!text) return undefined;
	const cleaned = String(text).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
	if (!cleaned) return undefined;
	return cleaned.length > 2048 ? `${cleaned.slice(0, 2045)}...` : cleaned;
};

const extractAuthorMetadata = (attributions: any[] = []) => {
	const sorted = [...attributions]
		.filter((a) => a && a.isAuthor)
		.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));

	const creators: string[] = [];
	let creatorOrcid: string | undefined;

	for (const attr of sorted) {
		const name = (attr.user?.fullName || attr.name || '').trim();
		if (name) {
			creators.push(name);
		}
		if (!creatorOrcid) {
			const rawOrcid = attr.orcid || attr.user?.orcid;
			const normalized = rawOrcid ? normalizeOrcid(rawOrcid) : null;
			if (normalized) {
				creatorOrcid = normalized;
			}
		}
	}

	return { creators, creatorOrcid };
};

const resolveInternalS3Url = (publicUrl: string): string | null => {
	const publicPrefix = (process.env.S3_PUBLIC_URL || '').trim().replace(/\/+$/, '');
	const endpoint = (process.env.S3_ENDPOINT || '').trim().replace(/\/+$/, '');
	const bucket = (process.env.S3_BUCKET || 'journal-assets').trim();
	if (!publicPrefix || !endpoint) return null;
	if (!publicUrl.startsWith(`${publicPrefix}/`)) return null;
	const keyPath = publicUrl.slice(publicPrefix.length + 1);
	return `${endpoint}/${bucket}/${keyPath}`;
};

const streamSha256FromUrl = async (url: string, timeoutMs: number): Promise<string> => {
	const response = await fetch(url, {
		method: 'GET',
		signal: AbortSignal.timeout(Math.max(timeoutMs, 15_000)),
	});
	if (!response.ok || !response.body) {
		throw new Error(`HTTP ${response.status} fetching PDF for checksum`);
	}
	const hash = createHash('sha256');
	let totalBytes = 0;
	for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
		totalBytes += chunk.byteLength;
		if (totalBytes > MAX_PDF_BYTES) {
			throw new Error(`PDF exceeds ${MAX_PDF_BYTES} byte checksum cap`);
		}
		hash.update(chunk);
	}
	if (totalBytes === 0) {
		throw new Error('Empty PDF payload');
	}
	return hash.digest('hex');
};

const computeDownloadablePdfSha256 = async (
	publicPdfUrl: string,
	timeoutMs: number,
): Promise<string | null> => {
	const internalUrl = resolveInternalS3Url(publicPdfUrl);
	if (internalUrl) {
		try {
			return await streamSha256FromUrl(internalUrl, timeoutMs);
		} catch (err: any) {
			console.warn(
				`[obraa] Internal S3 checksum fetch failed (${err?.message || err}); falling back to public URL`,
			);
		}
	}
	try {
		return await streamSha256FromUrl(publicPdfUrl, timeoutMs);
	} catch (err: any) {
		console.warn(`[obraa] Unable to compute PDF SHA-256 from ${publicPdfUrl}: ${err?.message || err}`);
		return null;
	}
};

const postJsonWithRetry = async (
	endpoint: string,
	payload: Record<string, any>,
	config: ObraaConfig,
): Promise<{ ok: boolean; status: number; body: any }> => {
	let lastError: any = null;

	for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
		try {
			const response = await fetch(endpoint, {
				method: 'POST',
				headers: {
					Authorization: `Bearer ${config.apiToken}`,
					'Content-Type': 'application/json',
					Accept: 'application/json',
				},
				body: JSON.stringify(payload),
				signal: AbortSignal.timeout(config.timeoutMs),
			});

			let parsedBody: any = null;
			const rawText = await response.text();
			try {
				parsedBody = rawText ? JSON.parse(rawText) : null;
			} catch {
				parsedBody = { raw: rawText };
			}

			if (response.status === 429 && attempt < MAX_RETRIES) {
				const retryAfterSec = Number.parseFloat(response.headers.get('retry-after') || '2');
				const waitMs = Math.min(
					Number.isFinite(retryAfterSec) ? retryAfterSec * 1000 : 2000,
					MAX_RETRY_AFTER_MS,
				);
				await sleep(waitMs);
				continue;
			}

			if (response.status >= 500 && attempt < MAX_RETRIES) {
				await sleep(500 * (attempt + 1));
				continue;
			}

			return { ok: response.ok, status: response.status, body: parsedBody };
		} catch (err) {
			lastError = err;
			if (attempt < MAX_RETRIES) {
				await sleep(500 * (attempt + 1));
				continue;
			}
		}
	}

	throw lastError || new Error('OBRAA request failed after retries');
};

const upsertWithImmutableFingerprintRetry = async (
	payload: Record<string, any>,
	config: ObraaConfig,
	dryRun = false,
): Promise<ObraaSyncOutcome> => {
	const endpoint = `${config.apiUrl}/api/link/upsert${dryRun ? '?dryRun=true' : ''}`;
	const requestBody = dryRun ? { ...payload, dryRun: true } : payload;

	let result = await postJsonWithRetry(endpoint, requestBody, config);

	if (
		result.status === 409 &&
		payload.sha256 &&
		JSON.stringify(result.body || {}).includes('IMMUTABLE_INITIAL_FINGERPRINT')
	) {
		console.info(
			`[obraa] Initial genesis fingerprint already sealed for ${payload.pid}; retrying metadata/version upsert without sha256.`,
		);
		const retryPayload = { ...requestBody };
		delete retryPayload.sha256;
		result = await postJsonWithRetry(endpoint, retryPayload, config);
	}

	if (!result.ok) {
		const code = result.body?.data?.code || result.body?.code || result.status;
		console.warn(
			`[obraa] Upsert failed for ${payload.pid} (HTTP ${result.status}, code=${code}, token=${maskToken(config.apiToken)})`,
		);
		return {
			pid: payload.pid,
			status: 'failed',
			httpStatus: result.status,
			reason: String(code),
			sha256: payload.sha256 || null,
		};
	}

	const apiStatus = dryRun
		? 'dry-run'
		: result.body?.status === 'created' || result.status === 201
			? 'created'
			: result.body?.status === 'unchanged'
				? 'unchanged'
				: 'updated';

	console.info(
		`[obraa] Synced ${payload.pid} -> ${apiStatus} (v${payload.version}${payload.sha256 ? `, sha256=${payload.sha256.slice(0, 12)}...` : ''})`,
	);

	return {
		pid: payload.pid,
		status: apiStatus,
		httpStatus: result.status,
		sha256: payload.sha256 || null,
	};
};

export const checkObraaConnection = async (): Promise<{
	ok: boolean;
	status: number;
	data?: any;
	error?: string;
}> => {
	const config = getConfig();
	if (!config.apiToken) {
		return { ok: false, status: 0, error: 'OBRAA_API_TOKEN is not configured' };
	}
	try {
		const response = await fetch(`${config.apiUrl}/api/partner/whoami`, {
			method: 'GET',
			headers: {
				Authorization: `Bearer ${config.apiToken}`,
				Accept: 'application/json',
			},
			signal: AbortSignal.timeout(config.timeoutMs),
		});
		const text = await response.text();
		let data: any;
		try {
			data = text ? JSON.parse(text) : null;
		} catch {
			data = { raw: text };
		}
		return { ok: response.ok, status: response.status, data };
	} catch (err: any) {
		return { ok: false, status: 0, error: err?.message || String(err) };
	}
};

export const syncPubToObraa = async (
	pubId: string,
	opts: { dryRun?: boolean; allowMissingPdf?: boolean } = {},
): Promise<ObraaSyncOutcome> => {
	const config = getConfig();
	if (!config.apiToken) {
		return { status: 'skipped', reason: 'not-configured' };
	}

	try {
		const pub = (await Pub.findOne({
			where: { id: pubId },
			include: [
				{ model: Community, as: 'community' },
				{ model: Release, as: 'releases' },
				{
					model: Export,
					as: 'exports',
					include: [{ model: WorkerTask, as: 'workerTask' }],
				},
				{
					model: PubAttribution,
					as: 'attributions',
					include: [includeUserModel({ as: 'user', required: false })],
				},
				{
					model: CollectionPub,
					as: 'collectionPubs',
					include: [{ model: Collection, as: 'collection' }],
				},
			],
		})) as any;

		if (!pub || !pub.community) {
			return { status: 'skipped', reason: 'pub-not-found' };
		}
		if (pub.community.cmsMode) {
			return { status: 'skipped', reason: 'cms-mode' };
		}

		const releases = pub.releases || [];
		if (releases.length === 0) {
			return { status: 'skipped', reason: 'unpublished-draft' };
		}

		const pid = normalizeSupportedPid(pub.doi);
		if (!pid) {
			return { status: 'skipped', reason: 'no-supported-pid' };
		}

		const baseDomain = process.env.BASE_DOMAIN || 'openscience.ph';
		const targetDomain = pub.community.domain
			? pub.community.domain
			: `${pub.community.subdomain}.${baseDomain}`;
		const landingUrl = `https://${targetDomain}/pub/${pub.slug}`;
		if (!isPublicHttpUrl(landingUrl)) {
			return { pid, status: 'skipped', reason: 'non-public-url' };
		}

		// Determine downloadable PDF parity with PubPub's Download button
		const bestPdfUrl = getBestDownloadUrl(pub, 'pdf');
		const latestHistoryKey = releases.reduce(
			(max: number, r: any) => Math.max(max, r.historyKey),
			-1,
		);
		const pendingPdfExport = (pub.exports || []).find(
			(exp: any) =>
				exp.format === 'pdf' &&
				exp.historyKey === latestHistoryKey &&
				!exp.url &&
				exp.workerTask &&
				!exp.workerTask.error,
		);

		// Avoid sealing a blank checksum while the release PDF export is still rendering
		if (!bestPdfUrl && pendingPdfExport && !opts.allowMissingPdf) {
			return { pid, status: 'skipped', reason: 'awaiting-pdf-export' };
		}

		let sha256: string | null = null;
		if (bestPdfUrl) {
			sha256 = await computeDownloadablePdfSha256(bestPdfUrl, config.timeoutMs);
		}

		const primaryCollection = getPrimaryCollection(pub.collectionPubs || []);
		const resourceType =
			primaryCollection?.kind === 'book'
				? 'Book'
				: primaryCollection?.kind === 'issue' || primaryCollection?.kind === 'conference'
					? 'JournalArticle'
					: 'Preprint';

		const { creators, creatorOrcid } = extractAuthorMetadata(pub.attributions || []);
		const publishedDate = getPubPublishedDate(pub) || new Date(pub.createdAt);
		const releaseDate = publishedDate.toISOString().slice(0, 10);

		// Resolve Pub license from PubPub's native License facet
		let licenseString = 'CC-BY-4.0';
		let rightsStatus: 'open_license' | 'public_domain' | 'all_rights_reserved' = 'open_license';
		try {
			const facets = await fetchFacetsForScope({ pubId: pub.id });
			const rendered = renderLicenseForPub({
				pub,
				community: pub.community,
				collectionPubs: pub.collectionPubs || [],
				license: facets.License.value,
			});
			const spdxIdentifier = licenseDetailsByKind[rendered.kind]?.spdxIdentifier;
			if (rendered.kind === 'copyright') {
				rightsStatus = 'all_rights_reserved';
				licenseString = 'All Rights Reserved';
			} else if (rendered.kind === 'cc-0') {
				rightsStatus = 'public_domain';
				licenseString = 'CC0-1.0';
			} else if (spdxIdentifier) {
				rightsStatus = 'open_license';
				licenseString = spdxIdentifier;
			}
		} catch (err: any) {
			console.warn(`[obraa] License facet fallback for ${pid}: ${err?.message || err}`);
		}

		const publisher = (pub.community.publishAs || pub.community.title || 'OpenScience.ph').trim();
		const publishedIn = (
			primaryCollection?.title ||
			pub.community.citeAs ||
			pub.community.title ||
			publisher
		).trim();

		const payload: Record<string, any> = {
			pid,
			url: landingUrl,
			title: pub.title || 'Untitled Article',
			...(creators.length > 0 && { creators }),
			...(creatorOrcid && { creator_orcid: creatorOrcid }),
			...(stripHtml(pub.description) && { description: stripHtml(pub.description) }),
			release_date: releaseDate,
			resource_type: resourceType,
			publisher,
			published_in: publishedIn,
			rights_holder: publisher,
			rights_status: rightsStatus,
			license: licenseString,
			tdm_reservation: config.tdmReservation,
			ai_disclosure: config.aiDisclosure,
			version: Math.max(1, releases.length),
			shoulder: 'p1',
			source_platform: 'pubpub',
			...(sha256 && { sha256 }),
		};

		return await upsertWithImmutableFingerprintRetry(payload, config, Boolean(opts.dryRun));
	} catch (err: any) {
		console.warn(`[obraa] syncPubToObraa(${pubId}) failed open: ${err?.message || err}`);
		return { status: 'failed', reason: err?.message || String(err) };
	}
};

export const syncCollectionToObraa = async (
	collectionId: string,
	opts: { dryRun?: boolean } = {},
): Promise<ObraaSyncOutcome> => {
	const config = getConfig();
	if (!config.apiToken) {
		return { status: 'skipped', reason: 'not-configured' };
	}

	try {
		const collection = (await Collection.findOne({
			where: { id: collectionId },
			include: [
				{ model: Community, as: 'community' },
				{
					model: CollectionAttribution,
					as: 'attributions',
					include: [includeUserModel({ as: 'user', required: false })],
				},
			],
		})) as any;

		if (!collection || !collection.community) {
			return { status: 'skipped', reason: 'collection-not-found' };
		}
		if (!collection.isPublic || collection.community.cmsMode) {
			return { status: 'skipped', reason: 'non-public-collection' };
		}

		const pid = normalizeSupportedPid(collection.doi || collection.metadata?.doi);
		if (!pid) {
			return { status: 'skipped', reason: 'no-supported-pid' };
		}

		const baseDomain = process.env.BASE_DOMAIN || 'openscience.ph';
		const targetDomain = collection.community.domain
			? collection.community.domain
			: `${collection.community.subdomain}.${baseDomain}`;
		const landingUrl = `https://${targetDomain}/${collection.slug}`;
		if (!isPublicHttpUrl(landingUrl)) {
			return { pid, status: 'skipped', reason: 'non-public-url' };
		}

		const { creators, creatorOrcid } = extractAuthorMetadata(collection.attributions || []);
		const rawDate = collection.metadata?.publicationDate || collection.createdAt;
		const releaseDate = rawDate ? new Date(rawDate).toISOString().slice(0, 10) : undefined;
		const collectionResourceType =
			collection.kind === 'book'
				? 'Book'
				: collection.kind === 'conference'
					? 'ConferenceProceeding'
					: collection.kind === 'issue'
						? 'Journal'
						: 'Collection';
		const publisher = (
			collection.community.publishAs ||
			collection.community.title ||
			'OpenScience.ph'
		).trim();

		const payload: Record<string, any> = {
			pid,
			url: landingUrl,
			title: collection.title || 'Untitled Collection',
			...(creators.length > 0 && { creators }),
			...(creatorOrcid && { creator_orcid: creatorOrcid }),
			...(stripHtml(collection.metadata?.description || collection.metadata?.summary) && {
				description: stripHtml(
					collection.metadata?.description || collection.metadata?.summary,
				),
			}),
			...(releaseDate && { release_date: releaseDate }),
			resource_type: collectionResourceType,
			publisher,
			published_in: (collection.community.title || publisher).trim(),
			rights_holder: publisher,
			rights_status: 'open_license',
			license: 'CC-BY-4.0',
			tdm_reservation: config.tdmReservation,
			ai_disclosure: config.aiDisclosure,
			version: 1,
			shoulder: 'p1',
			source_platform: 'pubpub',
		};

		return await upsertWithImmutableFingerprintRetry(payload, config, Boolean(opts.dryRun));
	} catch (err: any) {
		console.warn(
			`[obraa] syncCollectionToObraa(${collectionId}) failed open: ${err?.message || err}`,
		);
		return { status: 'failed', reason: err?.message || String(err) };
	}
};

export const tombstoneInObraa = async (
	rawPid: string,
	reason = 'Withdrawn by repository administrator.',
): Promise<ObraaSyncOutcome> => {
	const config = getConfig();
	if (!config.apiToken) {
		return { status: 'skipped', reason: 'not-configured' };
	}

	const pid = normalizeSupportedPid(rawPid);
	if (!pid) {
		return { status: 'skipped', reason: 'no-supported-pid' };
	}

	try {
		const result = await postJsonWithRetry(
			`${config.apiUrl}/api/link/tombstone`,
			{ pid, reason },
			config,
		);
		if (!result.ok) {
			console.warn(
				`[obraa] Tombstone failed for ${pid} (HTTP ${result.status}, token=${maskToken(config.apiToken)})`,
			);
			return { pid, status: 'failed', httpStatus: result.status };
		}
		console.info(`[obraa] Tombstoned ${pid} (${reason})`);
		return { pid, status: 'updated', httpStatus: result.status };
	} catch (err: any) {
		console.warn(`[obraa] tombstoneInObraa(${pid}) failed open: ${err?.message || err}`);
		return { pid, status: 'failed', reason: err?.message || String(err) };
	}
};
