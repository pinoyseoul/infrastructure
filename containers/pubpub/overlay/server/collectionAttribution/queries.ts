import type { CollectionAttributionCreationParams, UpdateParams } from 'types';

import type { Permissions } from './permissions';

import { CollectionAttribution, includeUserModel } from 'server/models';
import { defer } from 'server/utils/deferred';
import { syncCollectionToObraa } from 'server/utils/obraa';
import { expect } from 'utils/assert';
import ensureUserForAttribution from 'utils/ensureUserForAttribution';

export const getCollectionAttributions = (collectionId: string) =>
	CollectionAttribution.findAll({ where: { collectionId } });

export const createCollectionAttribution = async (
	inputValues: CollectionAttributionCreationParams,
) => {
	const newAttribution = await CollectionAttribution.create({
		userId: inputValues.userId,
		collectionId: inputValues.collectionId,
		name: inputValues.name,
		order: inputValues.order,
	});
	const populatedCollectionAttribution = expect(
		await CollectionAttribution.findOne({
			where: { id: newAttribution.id },
			attributes: { exclude: ['updatedAt'] },
			include: [includeUserModel({ required: false, as: 'user' })],
		}),
	);

	const populatedCollectionAttributionJson = populatedCollectionAttribution.toJSON();

	defer(async () => {
		await syncCollectionToObraa(inputValues.collectionId);
	});

	if (populatedCollectionAttribution.user) {
		return populatedCollectionAttributionJson;
	}
	return ensureUserForAttribution(populatedCollectionAttributionJson);
};

export const updateCollectionAttribution = async (
	inputValues: UpdateParams<CollectionAttribution> & { collectionAttributionId: string },
	updatePermissions: Permissions['update'],
) => {
	// Filter to only allow certain fields to be updated
	const filteredValues = {} as Pick<typeof inputValues, keyof typeof updatePermissions>;
	Object.keys(inputValues).forEach((key) => {
		if (updatePermissions && updatePermissions.some((update) => update === key)) {
			filteredValues[key] = inputValues[key];
		}
	});

	const existing = await CollectionAttribution.findByPk(inputValues.collectionAttributionId, {
		attributes: ['id', 'collectionId'],
	});
	await CollectionAttribution.update(filteredValues, {
		where: { id: inputValues.collectionAttributionId },
	});
	if (existing?.collectionId) {
		defer(async () => {
			await syncCollectionToObraa(existing.collectionId);
		});
	}
	return filteredValues;
};

export const destroyCollectionAttribution = async (inputValues: {
	collectionAttributionId: string;
}) => {
	const existing = await CollectionAttribution.findByPk(inputValues.collectionAttributionId, {
		attributes: ['id', 'collectionId'],
	});
	const result = await CollectionAttribution.destroy({
		where: { id: inputValues.collectionAttributionId },
	});
	if (existing?.collectionId) {
		defer(async () => {
			await syncCollectionToObraa(existing.collectionId);
		});
	}
	return result;
};
