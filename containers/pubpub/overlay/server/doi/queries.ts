import {
	createCrossrefDepositRecord,
	updateCrossrefDepositRecord,
} from 'server/crossrefDepositRecord/queries';
import { getCommunityDepositTarget } from 'server/depositTarget/queries';
import {
	Collection,
	CollectionAttribution,
	CollectionPub,
	Community,
	includeUserModel,
	Pub,
} from 'server/models';
import { defer } from 'server/utils/deferred';
import { syncCollectionToObraa, syncPubToObraa } from 'server/utils/obraa';
import buildPubOptions from 'server/utils/queryHelpers/pubOptions';
import { expect } from 'utils/assert';
import { getPrimaryCollectionPub } from 'utils/collections/primary';
import createDeposit, { getDois } from 'utils/crossref/createDeposit';

import { vetDepositIssns } from './issnGate';
import { canRegisterDoi } from './ownership';
import { submitDoiData } from './submit';

const collectionIncludes = [
	{
		model: CollectionAttribution,
		as: 'attributions',
		include: [includeUserModel({ as: 'user', required: false })],
	},
];

const findPrimaryCollectionPubForPub = async (pubId: string) => {
	const collectionPubs = await CollectionPub.findAll({
		where: { pubId },
		include: [
			{
				model: Collection,
				as: 'collection',
				include: collectionIncludes,
			},
		],
	});
	return getPrimaryCollectionPub(collectionPubs);
};

export const findCollection = (collectionId) =>
	Collection.findOne({ where: { id: collectionId }, include: collectionIncludes });

export const findPub = (pubId) =>
	Pub.findOne({
		where: { id: pubId },
		...buildPubOptions({
			getEdgesOptions: {
				includeTargetPub: true,
				includePub: true,
				includeCommunityForPubs: true,
			},
		}),
	});

const findCommunity = (communityId) =>
	Community.findOne({
		where: { id: communityId },
		attributes: [
			'id',
			'title',
			'electronicIssn',
			'printIssn',
			'domain',
			'subdomain',
			'citeAs',
			'publishAs',
			'cmsMode',
			'canonicalBaseUrl',
			'canonicalPubUrlTemplate',
		],
	});

export const persistCrossrefDepositRecord = async (ids, depositJson) => {
	const { collectionId, pubId } = ids;
	const targetModel = expect(
		pubId
			? await Pub.findOne({ where: { id: pubId } })
			: await Collection.findOne({ where: { id: collectionId } }),
	);
	const { crossrefDepositRecordId } = targetModel;

	if (crossrefDepositRecordId) {
		return updateCrossrefDepositRecord({
			crossrefDepositRecordId,
			depositJson,
		});
	}

	const crossrefDepositRecord = await createCrossrefDepositRecord({ depositJson });

	await (targetModel as Pub).update({
		crossrefDepositRecordId: crossrefDepositRecord.id,
	});

	return targetModel;
};

export const persistDoiData = async (ids, dois) => {
	const { collectionId, pubId } = ids;
	const { collection: collectionDoi, pub: pubDoi } = dois;
	const updates: Promise<any>[] = [];
	if (collectionId && collectionDoi) {
		updates.push(Collection.update({ doi: collectionDoi }, { where: { id: collectionId } }));
	}
	if (pubId && pubDoi) {
		updates.push(Pub.update({ doi: pubDoi }, { where: { id: pubId } }));
	}
	const results = await Promise.all(updates);
	if (pubId && pubDoi) {
		defer(async () => {
			await syncPubToObraa(pubId);
		});
	}
	if (collectionId && collectionDoi) {
		defer(async () => {
			await syncCollectionToObraa(collectionId);
		});
	}
	return results;
};

export const getDoiData = (
	{ communityId, collectionId, pubId, contentVersion, reviewType, reviewRecommendation },
	doiTarget,
	timestamp = new Date().getTime(),
	includeRelationships = true,
) =>
	Promise.all([
		findCommunity(communityId),
		collectionId && findCollection(collectionId),
		pubId && findPrimaryCollectionPubForPub(pubId),
		pubId && findPub(pubId),
		getCommunityDepositTarget(communityId, true),
	])
		.then(([community, collection, collectionPub, pub, depositTarget]) => {
			const resolvedCollection = collectionPub ? collectionPub.collection : collection;
			return createDeposit(
				{
					collectionPub,
					collection: resolvedCollection?.toJSON(),
					community: community?.toJSON(),
					pub: pub?.toJSON(),
					contentVersion,
					reviewType,
					reviewRecommendation,
				},
				doiTarget,
				depositTarget,
				timestamp,
				includeRelationships,
			);
		})
		.then(vetDepositIssns);

const assertDepositDoisAvailable = async ({ communityId, collectionId, pubId }, dois) => {
	const [community, collection, collectionPub, pub, depositTarget] = await Promise.all([
		findCommunity(communityId),
		collectionId && findCollection(collectionId),
		pubId && findPrimaryCollectionPubForPub(pubId),
		pubId && Pub.findByPk(pubId),
		getCommunityDepositTarget(communityId, true),
	]);
	const targets = { pub, collection: collectionPub ? collectionPub.collection : collection };
	await Promise.all(
		(['pub', 'collection'] as const).map(async (kind) => {
			const doi = dois[kind];
			const target = targets[kind];
			if (
				doi &&
				target &&
				!(await canRegisterDoi({
					community: expect(community).toJSON(),
					depositTarget,
					kind,
					target,
					doi,
				}))
			) {
				throw new Error(`The identifier ${doi} cannot be assigned by this journal.`);
			}
		}),
	);
};

const isArkDeposit = (dois: { pub?: string; collection?: string }, service?: string | null) => {
	if (service === 'ark') return true;
	const vals = [dois.pub, dois.collection].filter(Boolean) as string[];
	return vals.some((v) => v.toLowerCase().startsWith('ark:'));
};

export const setDoiData = async (
	{ communityId, collectionId, pubId, contentVersion, reviewType, reviewRecommendation },
	doiTarget,
) => {
	const depositParams = {
		communityId,
		collectionId,
		pubId,
		contentVersion,
		reviewType,
		reviewRecommendation,
	};

	const ids = { communityId, collectionId, pubId };
	const depositTarget = await getCommunityDepositTarget(communityId, true);

	// ARK-native path: run full metadata & ISSN gate + ownership check, persist ARK and deposit record snapshot
	const timestamp = new Date().getTime();
	const depositJson = await getDoiData(depositParams, doiTarget, timestamp);
	const { deposit, dois } = depositJson;

	if (isArkDeposit(dois, depositTarget?.service)) {
		await assertDepositDoisAvailable(ids, dois);
		await Promise.all([
			persistDoiData(ids, dois),
			persistCrossrefDepositRecord(ids, depositJson),
		]);
		return { deposit, dois };
	}

	// External Crossref DOI path (only if a journal explicitly configured a Crossref DepositTarget)
	if (reviewType) {
		await assertDepositDoisAvailable(ids, dois);
		await submitDoiData(deposit, timestamp, communityId);
		await Promise.all([
			persistDoiData(ids, dois),
			persistCrossrefDepositRecord(ids, depositJson),
		]);
		return { deposit, dois };
	}

	const timestampDisconnected = timestamp;
	const timestampConnected = timestamp + 1;
	const { deposit: depositDisconnected, dois: doisToDeposit } = await getDoiData(
		depositParams,
		doiTarget,
		timestampDisconnected,
		false,
	);
	await assertDepositDoisAvailable(ids, doisToDeposit);
	await submitDoiData(depositDisconnected, timestampDisconnected, communityId);
	const connectedJson = await getDoiData(depositParams, doiTarget, timestampConnected);
	await assertDepositDoisAvailable(ids, connectedJson.dois);
	await submitDoiData(connectedJson.deposit, timestampConnected, communityId);
	await Promise.all([
		persistDoiData(ids, connectedJson.dois),
		persistCrossrefDepositRecord(ids, connectedJson),
	]);
	return { deposit: connectedJson.deposit, dois: connectedJson.dois };
};

export const generateDoi = async ({ communityId, collectionId, pubId }, target) => {
	const [community, collection, pub, depositTarget] = await Promise.all([
		findCommunity(communityId),
		collectionId && findCollection(collectionId),
		pubId && findPub(pubId),
		getCommunityDepositTarget(communityId),
	]);

	return getDois(
		{
			pub,
			community,
			collection,
		},
		target,
		depositTarget,
	);
};
