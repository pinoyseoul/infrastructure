import type { z } from 'zod';

import type * as types from 'types';
import type { communityCreateSchema, communityUpdateSchema } from 'utils/api/schemas/community';

import { Op, QueryTypes } from 'sequelize';
import uuidv4 from 'uuid/v4';

import {
	Collection,
	CollectionAttribution,
	Community,
	Member,
	Page,
	Pub,
	PubAttribution,
	type User,
	WorkerTask,
} from 'server/models';
import { getCommunityIdsFromOrgMemberships } from 'server/orgMember/queries';
import { sequelize } from 'server/sequelize';
import { getSpamTagForCommunity } from 'server/spamTag/communityQueries';
import { defer } from 'server/utils/deferred';
import { BadRequestError } from 'server/utils/errors';
import { postToSlackAboutNewCommunity } from 'server/utils/slack';
import { addWorkerTask } from 'server/utils/workers';
import { isProd } from 'utils/environment';
import { generateAccessHash } from 'utils/hashes';
import { slugifyString } from 'utils/strings';

const forbiddenSubdomains = [
	'v1',
	'v2',
	'v3',
	'v4',
	'v5',
	'v6',
	'v7',
	'v8',
	'www',
	'dev',
	'analytics',
	'assets',
	'jake',
	'resize',
	'help',
	'testing',
	'test',
];

export class CommunityURLAlreadyExistsError extends Error {}

export const getCommunity = (communityId: string) => {
	return Community.findOne({
		where: { id: communityId },
	});
};

export const getAdminCommunitiesForUser = async (userId: string) => {
	const memberships = await Member.findAll({
		where: { userId, permissions: 'admin', communityId: { [Op.ne]: null } },
		attributes: ['communityId'],
		raw: true,
	});
	const directIds = memberships.map((m) => m.communityId).filter(Boolean) as string[];
	const orgIds = await getCommunityIdsFromOrgMemberships(userId, ['admin']);
	const communityIds = [...new Set([...directIds, ...orgIds])];
	if (communityIds.length === 0) {
		return [];
	}
	return Community.findAll({
		where: { id: communityIds },
		attributes: ['id', 'title', 'subdomain'],
		order: [['title', 'ASC']],
	});
};

export const createCommunity = async (
	inputValues: z.infer<typeof communityCreateSchema>,
	userData: User,
	alertAndSubscribe = true,
) => {
	const newCommunityId = uuidv4();
	const homePageId = uuidv4();
	const subdomain = slugifyString(inputValues.subdomain);
	if (forbiddenSubdomains.includes(subdomain)) {
		throw new CommunityURLAlreadyExistsError('URL already used');
	}
	const existingCommunity = await Community.findOne({
		where: { subdomain },
		attributes: ['id', 'subdomain'],
	});
	if (existingCommunity) {
		throw new CommunityURLAlreadyExistsError('URL already used');
	}
	const description = inputValues.description?.substring(0, 280).replace(/\n/g, ' ') || '';
	await Community.create(
		{
			id: newCommunityId,
			subdomain,
			title: inputValues.title,
			description,
			headerLogo: inputValues.headerLogo,
			heroLogo: inputValues.heroLogo,
			heroTitle: inputValues.heroLogo ? '' : inputValues.title,
			hideHeaderLogo: true,
			heroText: description,
			accentColorLight: inputValues.accentColorLight ?? '#ffffff',
			accentColorDark: inputValues.accentColorDark ?? '#000000',
			navigation: [{ type: 'page', id: homePageId }],
			hideCreatePubButton: true,
		},
		{ actorId: userData.id },
	);
	const newCommunityHomeLayout = JSON.parse(
		'[{"id":"kruw36cv","type":"text","content":{"text":{"type":"doc","attrs":{"meta":{}},"content":[{"type":"heading","attrs":{"level":1,"fixedId":"","id":"welcome-to-your-new-journal"},"content":[{"type":"text","text":"Welcome to your new Journal on OpenScience.ph"}]},{"type":"paragraph","attrs":{"class":null},"content":[{"type":"text","text":"To get started, click "},{"type":"text","marks":[{"type":"strong"}],"text":"Dashboard"},{"type":"text","text":" in the top-right corner and select the "},{"type":"text","marks":[{"type":"strong"}],"text":"Journal"},{"type":"text","text":" scope. From there you can customize your journal settings, invite editors, organize issues, and publish articles."}]}]},"align":"left","title":"Welcome","width":"wide"}},{"id":"xw3itri0","type":"pubs","content":{"limit":0,"title":"","pubIds":[],"collectionIds":[],"pubPreviewType":"medium"}}]',
	);
	const newpage = {
		id: homePageId,
		title: 'Home',
		slug: '',
		communityId: newCommunityId,
		isPublic: true,
		layout: newCommunityHomeLayout,
		viewHash: generateAccessHash(),
	};
	await Page.create(newpage);
	if (alertAndSubscribe) {
		defer(async () => {
			const spamTag = await getSpamTagForCommunity(newCommunityId);
			await postToSlackAboutNewCommunity({
				title: inputValues.title,
				subdomain,
				adminName: userData.fullName,
				adminEmail: userData.email,
				spamScore: spamTag?.spamScore,
				description,
				heroLogo: inputValues.heroLogo,
				accentColorDark: inputValues.accentColorDark,
			});
		});
	}
	await Member.create(
		{
			communityId: newCommunityId,
			userId: userData.id,
			permissions: 'admin',
		},
		{ hooks: false },
	);
	return { subdomain };
};

export const updateCommunity = async (
	inputValues: z.infer<typeof communityUpdateSchema>,
	updatePermissions,
	actorId = null,
) => {
	// Filter to only allow certain fields to be updated
	const filteredValues = {};
	Object.keys(inputValues).forEach((key) => {
		if (updatePermissions.includes(key)) {
			filteredValues[key] = inputValues[key];
		}
	});
	// @ts-expect-error ts-migrate(2339) FIXME: Property 'subdomain' does not exist on type '{}'.
	if (filteredValues.subdomain) {
		// @ts-expect-error ts-migrate(2339) FIXME: Property 'subdomain' does not exist on type '{}'.
		const subdomain = slugifyString(filteredValues.subdomain);
		if (forbiddenSubdomains.includes(subdomain)) {
			const community = await getCommunity(inputValues.communityId);
			if (community?.subdomain !== subdomain) {
				throw new BadRequestError(new Error('URL already used'));
			}
		}
		// @ts-expect-error ts-migrate(2339) FIXME: Property 'subdomain' does not exist on type '{}'.
		filteredValues.subdomain = subdomain;
	}

	await Community.update(filteredValues, {
		where: { id: inputValues.communityId },
		actorId,
		individualHooks: true,
	});
	return filteredValues;
};

export const isUserAffiliatedWithCommunity = async (userId: string, communityId: string) => {
	const promises = [
		Member.count({
			where: {
				communityId,
				userId,
			},
		}),

		Member.count({
			where: {
				userId,
			},
			include: [
				{
					model: Pub,
					as: 'pub',
					where: {
						communityId,
					},
				},
			],
		}),

		Member.count({
			where: {
				userId,
			},
			include: [
				{
					model: Collection,
					as: 'collection',
					where: {
						communityId,
					},
				},
			],
		}),

		PubAttribution.count({
			where: {
				userId,
			},
			include: [
				{
					model: Pub,
					as: 'pub',
					where: {
						communityId,
					},
				},
			],
		}),

		CollectionAttribution.count({
			where: {
				userId,
			},
			include: [
				{
					model: Collection,
					as: 'collection',
					where: {
						communityId,
					},
				},
			],
		}),
	];
	const counts = await Promise.all(promises);

	const isHere = counts.some((c) => c > 0);
	return isHere;
};

export const isUserAffiliatedWithAnyCommunity = async (userId: string) => {
	const result = await sequelize.query<{ isAffiliated: boolean }>(
		`
		SELECT EXISTS (
			SELECT 1
			FROM "Members" m
			WHERE m."userId" = :userId
				AND m."communityId" IS NOT NULL
		)
		OR EXISTS (
			SELECT 1
			FROM "Members" m
			INNER JOIN "Pubs" p ON p."id" = m."pubId"
			WHERE m."userId" = :userId
				AND p."communityId" IS NOT NULL
		)
		OR EXISTS (
			SELECT 1
			FROM "Members" m
			INNER JOIN "Collections" c ON c."id" = m."collectionId"
			WHERE m."userId" = :userId
				AND c."communityId" IS NOT NULL
		)
		OR EXISTS (
			SELECT 1
			FROM "PubAttributions" pa
			INNER JOIN "Pubs" p ON p."id" = pa."pubId"
			WHERE pa."userId" = :userId
				AND p."communityId" IS NOT NULL
		)
		OR EXISTS (
			SELECT 1
			FROM "CollectionAttributions" ca
			INNER JOIN "Collections" c ON c."id" = ca."collectionId"
			WHERE ca."userId" = :userId
				AND c."communityId" IS NOT NULL
		) AS "isAffiliated";
		`,
		{
			replacements: { userId },
			type: QueryTypes.SELECT,
			plain: true,
		},
	);

	return Boolean(result?.isAffiliated);
};

/**
 * check whether the user is affiliated with at least one community that has
 * been manually approved (spam tag status = 'confirmed-not-spam').
 *
 * this is stricter than isUserAffiliatedWithAnyCommunity: it prevents spam
 * users from getting a visible profile just by being part of an unreviewed
 * or spam-flagged community.
 */
export const isUserAffiliatedWithApprovedCommunity = async (userId: string) => {
	const result = await sequelize.query<{ isAffiliated: boolean }>(
		`
		SELECT EXISTS (
			SELECT 1
			FROM "Members" m
			INNER JOIN "Communities" cm ON cm."id" = m."communityId"
			INNER JOIN "SpamTags" st ON st."id" = cm."spamTagId"
			WHERE m."userId" = :userId
				AND st."status" = 'confirmed-not-spam'
		)
		OR EXISTS (
			SELECT 1
			FROM "Members" m
			INNER JOIN "Pubs" p ON p."id" = m."pubId"
			INNER JOIN "Communities" cm ON cm."id" = p."communityId"
			INNER JOIN "SpamTags" st ON st."id" = cm."spamTagId"
			WHERE m."userId" = :userId
				AND st."status" = 'confirmed-not-spam'
		)
		OR EXISTS (
			SELECT 1
			FROM "Members" m
			INNER JOIN "Collections" c ON c."id" = m."collectionId"
			INNER JOIN "Communities" cm ON cm."id" = c."communityId"
			INNER JOIN "SpamTags" st ON st."id" = cm."spamTagId"
			WHERE m."userId" = :userId
				AND st."status" = 'confirmed-not-spam'
		)
		OR EXISTS (
			SELECT 1
			FROM "PubAttributions" pa
			INNER JOIN "Pubs" p ON p."id" = pa."pubId"
			INNER JOIN "Communities" cm ON cm."id" = p."communityId"
			INNER JOIN "SpamTags" st ON st."id" = cm."spamTagId"
			WHERE pa."userId" = :userId
				AND st."status" = 'confirmed-not-spam'
		)
		OR EXISTS (
			SELECT 1
			FROM "CollectionAttributions" ca
			INNER JOIN "Collections" c ON c."id" = ca."collectionId"
			INNER JOIN "Communities" cm ON cm."id" = c."communityId"
			INNER JOIN "SpamTags" st ON st."id" = cm."spamTagId"
			WHERE ca."userId" = :userId
				AND st."status" = 'confirmed-not-spam'
		) AS "isAffiliated";
		`,
		{
			replacements: { userId },
			type: QueryTypes.SELECT,
			plain: true,
		},
	);

	return Boolean(result?.isAffiliated);
};

export const iterAllCommunities = async function* (limit = 10): AsyncGenerator<types.Community[]> {
	let offset = 0;
	while (true) {
		// biome-ignore lint/performance/noAwaitInLoops: shhhhhh
		const communities = await Community.findAll({
			limit,
			offset,
			raw: true,
		});
		yield communities as types.Community[];
		if (communities.length < limit) break;
		offset += limit;
	}
};

export const getOrStartCommunityExportTask = async (communityId: string, key: string) => {
	const pendingTask = await WorkerTask.findOne({
		where: {
			type: 'communityExport',
			input: {
				communityId,
			},
			isProcessing: true,
			error: null,
		},
		order: [['createdAt', 'DESC']],
	});

	if (pendingTask) {
		return pendingTask;
	}

	const workerTask = await addWorkerTask({
		type: 'communityExport',
		input: { communityId, key },
	});

	return workerTask;
};

export const getCommunityExports = async (communityId: string) => {
	const archives = await WorkerTask.findAll({
		where: {
			// Include legacy 'archive' type for backward compat with pre-rename records
			type: { [Op.in]: ['communityExport', 'archive'] },
			input: {
				communityId,
			},
		},
		attributes: ['id', 'createdAt', 'isProcessing', 'output', 'error'],
		order: [['createdAt', 'DESC']],
		limit: 20,
	});
	return archives;
};
