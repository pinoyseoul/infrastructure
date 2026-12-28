import crypto from 'crypto';
import { QueryTypes } from 'sequelize';

import { sequelize } from 'server/sequelize';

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

let tableEnsured = false;

export const ensureAtprotoTable = async (): Promise<void> => {
	if (tableEnsured) return;
	await sequelize.query(`
		CREATE TABLE IF NOT EXISTS "AtprotoAccounts" (
			"id" UUID PRIMARY KEY,
			"userId" UUID NOT NULL UNIQUE,
			"orcid" VARCHAR(32) UNIQUE,
			"did" VARCHAR(255) NOT NULL UNIQUE,
			"handle" VARCHAR(255) NOT NULL UNIQUE,
			"status" VARCHAR(32) NOT NULL DEFAULT 'pending',
			"createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
			"updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
		);
	`);
	tableEnsured = true;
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
	orcid?: string | null,
): Promise<AtprotoAccountRow | null> => {
	await ensureAtprotoTable();
	const rows = await sequelize.query<AtprotoAccountRow>(
		`SELECT * FROM "AtprotoAccounts"
		 WHERE "userId" = :userId OR (:orcid IS NOT NULL AND "orcid" = :orcid)
		 LIMIT 1`,
		{
			replacements: { userId, orcid: orcid || null },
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
		.slice(0, 20);
	if (label.length < 3) {
		label = `${label}scholar`.slice(0, 20);
	}
	if (RESERVED_HANDLES.has(label)) {
		label = `${label}user`.slice(0, 20);
	}
	return label;
};

export const isHandleAvailableOnCocoon = async (handle: string): Promise<boolean> => {
	const { internalUrl } = getCocoonConfig();
	try {
		const res = await fetch(
			`${internalUrl}/xrpc/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(handle)}`,
			{ signal: AbortSignal.timeout(4000) },
		);
		return res.status !== 200;
	} catch {
		return true;
	}
};

export const resolveAvailableHandle = async (
	firstName: string,
	preferredLabel?: string,
): Promise<string> => {
	const { baseDomain } = getCocoonConfig();
	const base = sanitizeHandleLabel(preferredLabel || firstName || 'researcher');
	for (let i = 0; i < 25; i++) {
		const label = i === 0 ? base : `${base.slice(0, 17)}${i + 1}`;
		if (RESERVED_HANDLES.has(label)) continue;
		const fullHandle = `${label}.${baseDomain}`;
		if (await isHandleAvailableOnCocoon(fullHandle)) {
			return fullHandle;
		}
	}
	return `${base.slice(0, 12)}${crypto.randomBytes(3).toString('hex')}.${baseDomain}`;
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
			const summaries = group?.summaries || [];
			for (const item of summaries) {
				const emp = item?.['employment-summary'];
				if (!emp) continue;
				const isCurrent = !emp['end-date'];
				const org = emp?.organization?.name?.trim();
				const role = emp?.['role-title']?.trim();
				if (org && isCurrent) {
					return role ? `${role}, ${org}` : `Researcher, ${org}`;
				}
			}
		}
		// Fallback to most recent past employment if no current one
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

interface LinkFacet {
	index: { byteStart: number; byteEnd: number };
	features: Array<{ $type: string; uri: string }>;
}

const buildLinkFacet = (fullText: string, url: string): LinkFacet | null => {
	const charIdx = fullText.indexOf(url);
	if (charIdx === -1) return null;
	const byteStart = Buffer.byteLength(fullText.slice(0, charIdx), 'utf8');
	const byteEnd = byteStart + Buffer.byteLength(url, 'utf8');
	return {
		index: { byteStart, byteEnd },
		features: [{ $type: 'app.bsky.richtext.facet#link', uri: url }],
	};
};

export const buildOpenScienceProfile = async (user: {
	fullName?: string | null;
	firstName?: string | null;
	slug?: string | null;
	orcid?: string | null;
}) => {
	const affiliation = await fetchOrcidAffiliation(user.orcid);
	const lines = [affiliation];
	const urls: string[] = [];

	if (user.orcid) {
		const orcidUrl = `https://orcid.org/${user.orcid}`;
		lines.push(`ORCID: ${orcidUrl}`);
		urls.push(orcidUrl);
	}
	if (user.slug) {
		const profileUrl = `https://journals.openscience.ph/user/${user.slug}`;
		lines.push(`OpenScience.ph: ${profileUrl}`);
		urls.push(profileUrl);
	}

	const description = lines.join('\n').slice(0, 256);
	const descriptionFacets = urls
		.map((u) => buildLinkFacet(description, u))
		.filter((f): f is LinkFacet => Boolean(f));

	return {
		$type: 'app.bsky.actor.profile',
		displayName: (user.fullName || user.firstName || 'OpenScience.ph Researcher').slice(0, 64),
		description,
		...(descriptionFacets.length > 0 ? { descriptionFacets } : {}),
	};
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
	const { internalUrl, adminPassword, configured } = getCocoonConfig();
	if (!configured) {
		throw new Error('Cocoon provisioning is not configured on this server.');
	}

	const existing = await getAtprotoAccountForUser(user.id, user.orcid);
	if (existing && existing.status === 'profile_synced') {
		return existing;
	}

	const email = (options?.email || user.email || '').trim().toLowerCase();
	if (!email || email.endsWith('@orcid.org')) {
		throw new Error('A deliverable email address is required to create your Bluesky account.');
	}

	let did = existing?.did || '';
	let handle = existing?.handle || '';
	let accessJwt = '';

	if (!existing) {
		handle = await resolveAvailableHandle(user.firstName || 'researcher', options?.preferredLabel);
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
			const errText = await inviteRes.text();
			throw new Error(`Failed to generate Cocoon invite: ${inviteRes.status} ${errText}`);
		}
		const { code: inviteCode } = (await inviteRes.json()) as { code: string };

		const createRes = await fetch(`${internalUrl}/xrpc/com.atproto.server.createAccount`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ handle, email, password, inviteCode }),
			signal: AbortSignal.timeout(8000),
		});
		if (!createRes.ok) {
			const errText = await createRes.text();
			throw new Error(`Failed to create Cocoon account: ${createRes.status} ${errText}`);
		}
		const created = (await createRes.json()) as { did: string; handle: string; accessJwt: string };
		did = created.did;
		handle = created.handle;
		accessJwt = created.accessJwt;

		await sequelize.query(
			`INSERT INTO "AtprotoAccounts" ("id", "userId", "orcid", "did", "handle", "status")
			 VALUES (:id, :userId, :orcid, :did, :handle, 'account_created')`,
			{
				replacements: {
					id: crypto.randomUUID(),
					userId: user.id,
					orcid: user.orcid || null,
					did,
					handle,
				},
			},
		);
	} else {
		const sessRes = await fetch(`${internalUrl}/xrpc/com.atproto.server.createSession`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ identifier: handle, password }),
			signal: AbortSignal.timeout(5000),
		});
		if (sessRes.ok) {
			const sess = (await sessRes.json()) as { accessJwt: string };
			accessJwt = sess.accessJwt;
		}
	}

	if (accessJwt) {
		const record = await buildOpenScienceProfile(user);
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
		if (putRes.ok) {
			await sequelize.query(
				`UPDATE "AtprotoAccounts" SET "status" = 'profile_synced', "updatedAt" = NOW() WHERE "did" = :did`,
				{ replacements: { did } },
			);
		} else {
			console.warn('[atproto] putRecord failed:', putRes.status, await putRes.text());
		}
	}

	const saved = await getAtprotoAccountForUser(user.id, user.orcid);
	if (!saved) {
		throw new Error('Failed to load provisioned ATProto account.');
	}
	return saved;
};
