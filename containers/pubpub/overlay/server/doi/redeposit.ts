import { Op } from 'sequelize';

import { getCommunityDepositTarget } from 'server/depositTarget/queries';
import { Collection, Community, CrossrefDepositRecord, Pub, Release } from 'server/models';
import { normalizePidPrefix } from 'utils/crossref/createDoi';
import normalizeIssn from 'utils/crossref/transform/issn';

import { assertCommunityApprovedForDoi } from './permissions';
import { getDoiData, setDoiData } from './queries';
import { isValidArkOrExternalIdentifier, validatePubRelationshipsForDeposit } from './validate';

/**
 * ARK-native bulk metadata & deposit record refresh for a Journal's assigned ARKs.
 * Rebuilds deposit metadata snapshots from current Journal/Issue/Article data,
 * runs local ISSN & relationship validation gates, and updates CrossrefDepositRecord
 * snapshots without making external Crossref HTTP requests.
 */

export type RedepositItem = {
	kind: 'collection' | 'pub';
	id: string;
	title: string;
	slug: string;
	doi: string;
};

export type RedepositStatus =
	| 'ready'
	| 'skipped'
	| 'error'
	| 'submitted'
	| 'succeeded'
	| 'warning'
	| 'failed'
	| 'unverified';

export type RedepositResult = RedepositItem & {
	status: RedepositStatus;
	message?: string;
	changes?: string[];
	submissionFile?: string;
	backupDepositRecordId?: string;
};

export type RedepositOptions = {
	pubSlug?: string;
	limit?: number;
};

export type RedepositPlan = {
	community: {
		id: string;
		title: string;
		subdomain: string;
		electronicIssn: string | null;
		printIssn: string | null;
	};
	doiPrefix: string;
	submissionHost: string | null;
	isTestCrossref: boolean;
	warnings: string[];
	items: RedepositItem[];
	skipped: {
		pubsWithoutDepositRecord: number;
		pubsWithoutRelease: number;
	};
};

export class RedepositError extends Error {}

export type RedepositProgress = {
	phase: 'sending' | 'verifying';
	total: number;
	processed: number;
	current: RedepositItem | null;
	results: RedepositResult[];
};

type RunOptions = {
	onProgress?: (progress: RedepositProgress) => void | Promise<void>;
	shouldStop?: () => boolean | Promise<boolean>;
	checkOnly?: boolean;
	verifyForMs?: number;
	verifyIntervalMs?: number;
};

const getLocalIssnWarnings = (community: Community): string[] => {
	const entries = [
		{ type: 'electronic', raw: community.electronicIssn },
		{ type: 'print', raw: community.printIssn },
	].filter((e) => e.raw?.trim());

	if (!entries.length) {
		return [
			'This journal has no ISSN set in its settings; only issues with their own ISSNs will include one.',
		];
	}

	const warnings: string[] = [];
	for (const { type, raw } of entries) {
		if (!normalizeIssn(raw)) {
			warnings.push(
				`The journal's ${type} ISSN "${raw}" failed format validation and will be omitted from metadata records.`,
			);
		}
	}
	return warnings;
};

export const getRedepositPlan = async (
	communityId: string,
	options: RedepositOptions = {},
): Promise<RedepositPlan> => {
	const { pubSlug, limit } = options;
	const isPartial = Boolean(pubSlug || limit);
	const [community, depositTarget] = await Promise.all([
		Community.findByPk(communityId, {
			attributes: ['id', 'title', 'subdomain', 'electronicIssn', 'printIssn', 'citeAs'],
		}),
		getCommunityDepositTarget(communityId),
	]);

	if (!community) {
		throw new RedepositError('Journal not found.');
	}

	const doiPrefix = normalizePidPrefix(depositTarget?.doiPrefix, depositTarget?.service ?? 'ark');
	const warnings = getLocalIssnWarnings(community);

	const [collections, pubs] = await Promise.all([
		isPartial
			? []
			: Collection.findAll({
					where: {
						communityId,
						doi: { [Op.iLike]: 'ark:%' },
					},
					attributes: ['id', 'title', 'slug', 'doi'],
					order: [['createdAt', 'ASC']],
				}),
		Pub.findAll({
			where: {
				communityId,
				doi: { [Op.iLike]: 'ark:%' },
				...(pubSlug ? { slug: pubSlug } : {}),
			},
			attributes: ['id', 'title', 'slug', 'doi'],
			include: [{ model: Release, as: 'releases', attributes: ['id'], required: false }],
			order: [['createdAt', 'ASC']],
			...(limit ? { limit } : {}),
		}),
	]);

	let pubsWithoutRelease = 0;
	const items: RedepositItem[] = [];

	for (const c of collections) {
		if (c.doi) {
			items.push({
				kind: 'collection',
				id: c.id,
				title: c.title || c.slug,
				slug: c.slug,
				doi: c.doi,
			});
		}
	}

	for (const p of pubs) {
		if (!p.releases?.length) {
			pubsWithoutRelease += 1;
			continue;
		}
		if (p.doi) {
			items.push({
				kind: 'pub',
				id: p.id,
				title: p.title || p.slug,
				slug: p.slug,
				doi: p.doi,
			});
		}
	}

	return {
		community: {
			id: community.id,
			title: community.title,
			subdomain: community.subdomain,
			electronicIssn: community.electronicIssn ?? null,
			printIssn: community.printIssn ?? null,
		},
		doiPrefix,
		submissionHost: 'Local ARK Registry',
		isTestCrossref: false,
		warnings,
		items,
		skipped: {
			pubsWithoutDepositRecord: 0,
			pubsWithoutRelease,
		},
	};
};

const refreshItem = async (
	communityId: string,
	item: RedepositItem,
	checkOnly: boolean,
): Promise<RedepositResult> => {
	if (!isValidArkOrExternalIdentifier(item.doi)) {
		return {
			...item,
			status: 'skipped',
			message: `Invalid identifier format: ${item.doi}`,
		};
	}

	if (item.kind === 'pub') {
		const issues = await validatePubRelationshipsForDeposit(item.id);
		if (issues.length > 0) {
			return {
				...item,
				status: 'skipped',
				message: issues.map((i) => i.message).join('; '),
			};
		}
	}

	const params = {
		communityId,
		collectionId: item.kind === 'collection' ? item.id : null,
		pubId: item.kind === 'pub' ? item.id : null,
		contentVersion: null,
		reviewType: null,
		reviewRecommendation: null,
	};

	const preview = await getDoiData(params, item.kind);
	const issnNotes = (preview as any).issnNotes as string[] | undefined;

	if (checkOnly) {
		return {
			...item,
			status: 'ready',
			message: issnNotes?.length ? issnNotes.join(' ') : undefined,
		};
	}

	await setDoiData(params, item.kind);
	return {
		...item,
		status: issnNotes?.length ? 'warning' : 'succeeded',
		message: issnNotes?.length ? issnNotes.join(' ') : 'ARK metadata record refreshed.',
	};
};

export const runRedeposit = async (plan: RedepositPlan, options: RunOptions = {}) => {
	const { onProgress, shouldStop, checkOnly = false } = options;
	const communityId = plan.community.id;

	if (!checkOnly) {
		await assertCommunityApprovedForDoi(communityId);
	}

	const results: RedepositResult[] = [];
	let stopped = false;

	for (const item of plan.items) {
		if (shouldStop && (await shouldStop())) {
			stopped = true;
			break;
		}
		let result: RedepositResult;
		try {
			result = await refreshItem(communityId, item, checkOnly);
		} catch (err: any) {
			result = {
				...item,
				status: 'error',
				message: `Unexpected error: ${err?.message ?? err}`,
			};
		}
		results.push(result);
		await onProgress?.({
			phase: 'sending',
			total: plan.items.length,
			processed: results.length,
			current: item,
			results,
		});
	}

	const counts = results.reduce(
		(acc, result) => ({ ...acc, [result.status]: (acc[result.status] ?? 0) + 1 }),
		{} as Partial<Record<RedepositStatus, number>>,
	);

	return {
		total: plan.items.length,
		processed: results.length,
		notRun: plan.items.length - results.length,
		counts,
		stopped,
		results,
	};
};

export type RedepositSummary = Awaited<ReturnType<typeof runRedeposit>>;
