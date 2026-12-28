import crypto from 'crypto';
import { QueryTypes } from 'sequelize';

import { sequelize } from 'server/sequelize';

const MAX_HANDLE_LEN = 18;
const MIN_HANDLE_LEN = 3;

const RESERVED_HANDLES = new Set([
	'www',
	'journals',
	'press',
	'storage',
	'api',
	'bluesky',
	'social',
	'mail',
	'admin',
	'dataverse',
	'pubpub',
	'oauth',
	'xrpc',
	'root',
	'support',
	'noreply',
	'obra',
	'scholar',
	'help',
	'blog',
	'docs',
	'status',
	'security',
	'about',
	'dev',
	'test',
	'info',
]);

export interface AtprotoAccountRow {
	id: string;
	userId: string;
	orcid: string | null;
	did: string;
	handle: string;
	status: 'pending' | 'account_created' | 'profile_synced';
	createdAt: string;
	updatedAt: string;
}

let schemaReadyPromise: Promise<void> | null = null;

export const ensureAtprotoTables = async (): Promise<void> => {
	if (!schemaReadyPromise) {
		schemaReadyPromise = (async () => {
			await sequelize.query(`
				ALTER TABLE "Users"
				ADD COLUMN IF NOT EXISTS "orcidVerifiedAt" TIMESTAMPTZ;
			`);
			await sequelize.query(`
				CREATE TABLE IF NOT EXISTS "AtprotoAccounts" (
					"id" UUID PRIMARY KEY,
					"userId" UUID NOT NULL UNIQUE REFERENCES "Users"("id") ON DELETE CASCADE,
					"orcid" VARCHAR(32) UNIQUE,
					"did" VARCHAR(255) NOT NULL UNIQUE,
					"handle" VARCHAR(255) NOT NULL UNIQUE,
					"status" VARCHAR(32) NOT NULL DEFAULT 'pending',
					"createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
					"updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
				);
			`);
		})().catch((err) => {
			schemaReadyPromise = null;
			throw err;
		});
	}
	return schemaReadyPromise;
};

export const markOrcidVerified = async (userId: string): Promise<void> => {
	await ensureAtprotoTables();
	await sequelize.query(
		`UPDATE "Users" SET "orcidVerifiedAt" = COALESCE("orcidVerifiedAt", NOW()) WHERE "id" = :userId`,
		{ replacements: { userId } },
	);
};

export const isOrcidVerified = async (userId: string): Promise<boolean> => {
	await ensureAtprotoTables();
	const rows = await sequelize.query<{ orcidVerifiedAt: string | null }>(
		`SELECT "orcidVerifiedAt" FROM "Users" WHERE "id" = :userId LIMIT 1`,
		{ replacements: { userId }, type: QueryTypes.SELECT },
	);
	return Boolean(rows[0]?.orcidVerifiedAt);
};

export const getCocoonConfig = () => {
	const internalUrl = (process.env.COCOON_INTERNAL_URL || 'http://cocoon:8080').replace(/\/+$/, '');
	const adminPassword = process.env.COCOON_ADMIN_PASSWORD || '';
	const baseDomain = process.env.BASE_DOMAIN || 'openscience.ph';
	return {
		internalUrl,
		adminPassword,
		baseDomain,
		configured: Boolean(internalUrl && adminPassword),
	};
};

export const getAtprotoAccountForUser = async (
	userId: string,
): Promise<AtprotoAccountRow | null> => {
	await ensureAtprotoTables();
	const rows = await sequelize.query<AtprotoAccountRow>(
		`SELECT * FROM "AtprotoAccounts" WHERE "userId" = :userId LIMIT 1`,
		{
			replacements: { userId },
			type: QueryTypes.SELECT,
		},
	);
	return rows[0] || null;
};

export const sanitizeHandleLabel = (raw: string): string => {
	let label = (raw || '')
		.toLowerCase()
		.normalize('NFKD')
		.replace(/[\u0300-\u036f]/g, '')
		.replace(/[^a-z0-9-]+/g, '')
		.replace(/^-+|-+$/g, '')
		.slice(0, MAX_HANDLE_LEN);
	if (label.length < MIN_HANDLE_LEN || RESERVED_HANDLES.has(label)) {
		label = `os${crypto.randomBytes(3).toString('hex')}`;
	}
	return label;
};

const candidateWithSuffix = (base: string, idx: number): string => {
	if (idx === 0) return base.slice(0, MAX_HANDLE_LEN);
	const suffix = String(idx + 1);
	const head = base.slice(0, MAX_HANDLE_LEN - suffix.length).replace(/-+$/g, '') || 'os';
	return `${head}${suffix}`;
};

export const isHandleAvailableOnCocoon = async (handle: string): Promise<boolean | null> => {
	const { internalUrl } = getCocoonConfig();
	try {
		const res = await fetch(
			`${internalUrl}/xrpc/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(handle)}`,
			{ signal: AbortSignal.timeout(4000) },
		);
		if (res.status === 200) return false;
		if (res.status === 400 || res.status === 404) return true;
		return null;
	} catch {
		return null;
	}
};

export const resolveAvailableHandle = async (
	firstName: string,
	preferredLabel?: string,
): Promise<string> => {
	const { baseDomain } = getCocoonConfig();
	const base = sanitizeHandleLabel(preferredLabel || firstName || '');
	for (let i = 0; i < 20; i++) {
		const label = candidateWithSuffix(base, i);
		if (label.length < MIN_HANDLE_LEN || RESERVED_HANDLES.has(label)) continue;
		const fullHandle = `${label}.${baseDomain}`;
		const avail = await isHandleAvailableOnCocoon(fullHandle);
		if (avail === true) {
			return fullHandle;
		}
	}
	return `os${crypto.randomBytes(4).toString('hex')}.${baseDomain}`;
};

export const fetchOrcidAffiliation = async (orcid?: string | null): Promise<string> => {
	const fallback = 'Researcher on OpenScience.ph';
	if (!orcid) return fallback;
	try {
		const res = await fetch(`https://pub.orcid.org/v3.0/${encodeURIComponent(orcid)}/employments`, {
			headers: { Accept: 'application/json' },
			signal: AbortSignal.timeout(4000),
		});
		if (!res.ok) return fallback;
		const data: any = await res.json();
		const groups = data?.['affiliation-group'] || [];
		for (const group of groups) {
			for (const item of group?.summaries || []) {
				const emp = item?.['employment-summary'];
				if (!emp) continue;
				const org = emp?.organization?.name?.trim();
				const role = emp?.['role-title']?.trim();
				if (org && !emp['end-date']) {
					return role ? `${role}, ${org}` : `Researcher, ${org}`;
				}
			}
		}
		const firstEmp = groups?.[0]?.summaries?.[0]?.['employment-summary'];
		const org = firstEmp?.organization?.name?.trim();
		const role = firstEmp?.['role-title']?.trim();
		if (org) {
			return role ? `${role}, ${org}` : `Researcher, ${org}`;
		}
	} catch (err) {
		console.warn('[atproto] ORCID employments lookup failed:', err);
	}
	return fallback;
};

const createLinkRecord = async (
	internalUrl: string,
	accessJwt: string,
	did: string,
	url: string,
	title: string,
): Promise<{ uri: string; cid: string } | null> => {
	const res = await fetch(`${internalUrl}/xrpc/com.atproto.repo.createRecord`, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			Authorization: `Bearer ${accessJwt}`,
		},
		body: JSON.stringify({
			repo: did,
			collection: 'app.bsky.actor.link',
			validate: true,
			record: {
				$type: 'app.bsky.actor.link',
				url,
				title,
				createdAt: new Date().toISOString(),
			},
		}),
		signal: AbortSignal.timeout(5000),
	});
	if (!res.ok) {
		console.warn('[atproto] createRecord app.bsky.actor.link failed:', res.status, await res.text());
		return null;
	}
	const data = (await res.json()) as { uri: string; cid: string };
	return { uri: data.uri, cid: data.cid };
};

export const syncCocoonProfile = async (
	did: string,
	accessJwt: string,
	user: {
		id: string;
		fullName?: string | null;
		firstName?: string | null;
		slug?: string | null;
		orcid?: string | null;
	},
): Promise<boolean> => {
	const { internalUrl } = getCocoonConfig();
	const verifiedOrcid = user.orcid && (await isOrcidVerified(user.id)) ? user.orcid : null;
	const affiliation = await fetchOrcidAffiliation(verifiedOrcid);

	const lines = [affiliation];
	const linkRefs: Array<{ uri: string; cid: string }> = [];

	if (verifiedOrcid) {
		const orcidUrl = `https://orcid.org/${verifiedOrcid}`;
		lines.push(`ORCID: ${orcidUrl}`);
		const ref = await createLinkRecord(internalUrl, accessJwt, did, orcidUrl, 'ORCID');
		if (ref) linkRefs.push(ref);
	}
	if (user.slug) {
		const osUrl = `https://journals.openscience.ph/user/${user.slug}`;
		lines.push(`OpenScience.ph: ${osUrl}`);
		const ref = await createLinkRecord(internalUrl, accessJwt, did, osUrl, 'OpenScience.ph');
		if (ref) linkRefs.push(ref);
	}

	let existingProfile: Record<string, any> = {};
	try {
		const getRes = await fetch(
			`${internalUrl}/xrpc/com.atproto.repo.getRecord?repo=${encodeURIComponent(did)}&collection=app.bsky.actor.profile&rkey=self`,
			{ signal: AbortSignal.timeout(4000) },
		);
		if (getRes.ok) {
			const existingData = (await getRes.json()) as { value?: Record<string, any> };
			existingProfile = existingData?.value || {};
		}
	} catch {
		// No existing profile yet
	}

	const record = {
		...existingProfile,
		$type: 'app.bsky.actor.profile',
		displayName: (user.fullName || user.firstName || 'OpenScience.ph Researcher').slice(0, 64),
		description: lines.join('\n').slice(0, 256),
		...(linkRefs.length > 0 ? { links: linkRefs } : {}),
	};

	const putRes = await fetch(`${internalUrl}/xrpc/com.atproto.repo.putRecord`, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			Authorization: `Bearer ${accessJwt}`,
		},
		body: JSON.stringify({
			repo: did,
			collection: 'app.bsky.actor.profile',
			rkey: 'self',
			validate: true,
			record,
		}),
		signal: AbortSignal.timeout(5000),
	});

	if (!putRes.ok) {
		console.warn('[atproto] putRecord profile failed:', putRes.status, await putRes.text());
		return false;
	}

	await sequelize.query(
		`UPDATE "AtprotoAccounts" SET "status" = 'profile_synced', "updatedAt" = NOW() WHERE "did" = :did`,
		{ replacements: { did } },
	);
	return true;
};

export const provisionCocoonForUser = async (
	user: {
		id: string;
		email: string;
		firstName?: string | null;
		fullName?: string | null;
		slug?: string | null;
		orcid?: string | null;
	},
	password: string,
	options?: { email?: string; preferredLabel?: string },
): Promise<AtprotoAccountRow> => {
	const { internalUrl, adminPassword, baseDomain, configured } = getCocoonConfig();
	if (!configured) {
		throw new Error('Cocoon provisioning is not configured on this server.');
	}
	await ensureAtprotoTables();

	const existing = await getAtprotoAccountForUser(user.id);
	if (existing && existing.status === 'profile_synced') {
		return existing;
	}
	if (existing && existing.status === 'pending') {
		throw new Error('Account creation is already in progress. Please refresh in a moment.');
	}

	const email = (options?.email || user.email || '').trim().toLowerCase();
	if (!email || email.endsWith('@orcid.org')) {
		throw new Error('A deliverable email address is required to create your Bluesky account.');
	}

	let did = existing?.did || '';
	let handle = existing?.handle || '';
	let accessJwt = '';

	if (!existing) {
		const lockId = crypto.randomUUID();
		const pendingDid = `pending:${user.id}`;
		const pendingHandle = `pending:${user.id}`;
		const verifiedOrcid = user.orcid && (await isOrcidVerified(user.id)) ? user.orcid : null;

		try {
			await sequelize.query(
				`INSERT INTO "AtprotoAccounts" ("id", "userId", "orcid", "did", "handle", "status")
				 VALUES (:id, :userId, :orcid, :did, :handle, 'pending')`,
				{
					replacements: {
						id: lockId,
						userId: user.id,
						orcid: verifiedOrcid,
						did: pendingDid,
						handle: pendingHandle,
					},
				},
			);
		} catch {
			throw new Error('Provisioning already started for this user. Please refresh.');
		}

		try {
			const authHeader = `Basic ${Buffer.from(`admin:${adminPassword}`).toString('base64')}`;
			const inviteRes = await fetch(`${internalUrl}/xrpc/com.atproto.server.createInviteCode`, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					Authorization: authHeader,
				},
				body: JSON.stringify({ useCount: 1 }),
				signal: AbortSignal.timeout(5000),
			});
			if (!inviteRes.ok) {
				throw new Error(`Failed to generate Cocoon invite (${inviteRes.status})`);
			}
			const { code: inviteCode } = (await inviteRes.json()) as { code: string };

			const base = sanitizeHandleLabel(options?.preferredLabel || user.firstName || '');
			let created: { did: string; handle: string; accessJwt: string } | null = null;
			let lastErr = '';

			for (let i = 0; i < 10; i++) {
				const label = candidateWithSuffix(base, i);
				if (label.length < MIN_HANDLE_LEN || RESERVED_HANDLES.has(label)) continue;
				const candidateHandle = `${label}.${baseDomain}`;
				const avail = await isHandleAvailableOnCocoon(candidateHandle);
				if (avail === false) continue;

				const createRes = await fetch(`${internalUrl}/xrpc/com.atproto.server.createAccount`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ handle: candidateHandle, email, password, inviteCode }),
					signal: AbortSignal.timeout(8000),
				});
				if (createRes.ok) {
					created = (await createRes.json()) as { did: string; handle: string; accessJwt: string };
					break;
				}
				lastErr = await createRes.text();
				if (!/HandleNotAvailable|InvalidHandle|reserved/i.test(lastErr)) {
					throw new Error(`Cocoon createAccount failed: ${createRes.status} ${lastErr}`);
				}
			}

			if (!created) {
				throw new Error(`Could not reserve an available handle: ${lastErr}`);
			}

			did = created.did;
			handle = created.handle;
			accessJwt = created.accessJwt;

			await sequelize.query(
				`UPDATE "AtprotoAccounts"
				 SET "did" = :did, "handle" = :handle, "status" = 'account_created', "updatedAt" = NOW()
				 WHERE "id" = :id`,
				{ replacements: { id: lockId, did, handle } },
			);
		} catch (err) {
			await sequelize.query(
				`DELETE FROM "AtprotoAccounts" WHERE "id" = :id AND "status" = 'pending'`,
				{ replacements: { id: lockId } },
			);
			throw err;
		}
	} else {
		const sessRes = await fetch(`${internalUrl}/xrpc/com.atproto.server.createSession`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ identifier: handle, password }),
			signal: AbortSignal.timeout(5000),
		});
		if (!sessRes.ok) {
			throw new Error('Could not sign into Cocoon with that password to complete profile sync.');
		}
		const sess = (await sessRes.json()) as { accessJwt: string };
		accessJwt = sess.accessJwt;
	}

	await syncCocoonProfile(did, accessJwt, user);

	const saved = await getAtprotoAccountForUser(user.id);
	if (!saved) {
		throw new Error('Failed to load provisioned ATProto account.');
	}
	return saved;
};

export const unlinkAtprotoAccount = async (userId: string): Promise<void> => {
	await ensureAtprotoTables();
	await sequelize.query(`DELETE FROM "AtprotoAccounts" WHERE "userId" = :userId`, {
		replacements: { userId },
	});
};
