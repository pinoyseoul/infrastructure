import type { RelationTypeName } from 'utils/pubEdge/relations';

import { Op } from 'sequelize';

import { Collection, type ExternalPublication, Pub, PubEdge } from 'server/models';
import { getPubEdgeIncludes } from 'server/utils/queryHelpers/pubEdgeOptions';

export type RelationshipIssue = {
	type:
		| 'internal_not_deposited'
		| 'external_doi_not_in_crossref'
		| 'external_doi_not_crossref_registrar'
		| 'external_url_no_doi_found';
	message: string;
	edgeId: string;
	targetTitle: string;
	targetDoi?: string;
	targetUrl?: string;
	relationType: RelationTypeName;
	targetPubId?: string;
	targetPubSlug?: string;
	targetCommunitySubdomain?: string;
};

type PubEdgeWithRelations = PubEdge & {
	targetPub?: Pub & { community?: { subdomain: string } };
	pub?: Pub & { community?: { subdomain: string } };
	externalPublication?: ExternalPublication;
};

const ARK_PATTERN = /^ark:\/?\d+\/[a-zA-Z0-9_.\-/]+$/i;
const DOI_PATTERN = /^10\.\d{4,9}\/[-._;()/:a-zA-Z0-9]+$/i;
const HANDLE_PATTERN = /^hdl:[^\s]+$/i;
const HTTP_PATTERN = /^https?:\/\/[^\s]+$/i;

export const isValidArkOrExternalIdentifier = (value: string): boolean => {
	const trimmed = value.trim();
	return (
		ARK_PATTERN.test(trimmed) ||
		DOI_PATTERN.test(trimmed) ||
		HANDLE_PATTERN.test(trimmed) ||
		HTTP_PATTERN.test(trimmed)
	);
};

export const normalizeArkIdentifier = (value: string): string => {
	const trimmed = value.trim();
	if (/^ark:\//i.test(trimmed)) {
		return `ark:${trimmed.slice(5)}`.toLowerCase();
	}
	if (/^ark:/i.test(trimmed)) {
		return trimmed.toLowerCase();
	}
	return trimmed;
};

const getEdgeTarget = (edge: PubEdgeWithRelations, isInbound: boolean) => {
	if (edge.externalPublication) {
		return { type: 'external' as const, externalPublication: edge.externalPublication };
	}

	const targetPub = isInbound ? edge.pub : edge.targetPub;
	if (targetPub) {
		return { type: 'internal' as const, pub: targetPub };
	}

	return null;
};

const checkEdgeForIssues = async (
	edge: PubEdgeWithRelations,
	isInbound: boolean,
): Promise<RelationshipIssue | null> => {
	const target = getEdgeTarget(edge, isInbound);
	if (!target) {
		return null;
	}

	// ARK-native validation: verify internal linked articles have valid ARK or external PID syntax
	if (target.type === 'internal') {
		const { pub } = target;
		if (!pub.doi) {
			return null;
		}
		if (!isValidArkOrExternalIdentifier(pub.doi)) {
			return {
				type: 'internal_not_deposited',
				message: `"${pub.title}" has an invalid persistent identifier format (${pub.doi}). Expected an ARK (ark:14373/...), external DOI (10.xxxx/...), Handle, or permanent URL.`,
				edgeId: edge.id,
				targetTitle: pub.title,
				targetDoi: pub.doi,
				relationType: edge.relationType,
				targetPubId: pub.id,
				targetPubSlug: pub.slug,
				targetCommunitySubdomain: pub.community?.subdomain,
			};
		}
		return null;
	}

	// External publications are optional links (DOI, ARK, Handle, or URL) — never block on Crossref registrar checks
	return null;
};

export const validatePubRelationshipsForDeposit = async (
	pubId: string,
): Promise<RelationshipIssue[]> => {
	const pub = await Pub.findByPk(pubId, { attributes: ['id', 'title', 'slug', 'doi'] });
	const issues: RelationshipIssue[] = [];

	// Validate the article's own identifier syntax and uniqueness if already assigned
	if (pub?.doi) {
		const trimmed = pub.doi.trim();
		if (!isValidArkOrExternalIdentifier(trimmed)) {
			issues.push({
				type: 'internal_not_deposited',
				message: `Assigned identifier "${trimmed}" is not a valid ARK, DOI, Handle, or URL.`,
				edgeId: `self-format-${pub.id}`,
				targetTitle: pub.title,
				targetDoi: trimmed,
				relationType: 'supplement',
				targetPubId: pub.id,
				targetPubSlug: pub.slug,
			});
		} else if (/^ark:/i.test(trimmed)) {
			const modernArk = normalizeArkIdentifier(trimmed);
			const legacyArk = modernArk.replace(/^ark:/i, 'ark:/');
			const [duplicatePub, duplicateCollection] = await Promise.all([
				Pub.findOne({
					where: {
						id: { [Op.ne]: pub.id },
						[Op.or]: [
							{ doi: { [Op.iLike]: modernArk } },
							{ doi: { [Op.iLike]: legacyArk } },
						],
					},
					attributes: ['id', 'title', 'slug'],
				}),
				Collection.findOne({
					where: {
						[Op.or]: [
							{ doi: { [Op.iLike]: modernArk } },
							{ doi: { [Op.iLike]: legacyArk } },
						],
					},
					attributes: ['id', 'title', 'slug'],
				}),
			]);
			if (duplicatePub) {
				issues.push({
					type: 'internal_not_deposited',
					message: `ARK "${trimmed}" is already assigned to another article ("${duplicatePub.title}").`,
					edgeId: `self-dup-pub-${pub.id}`,
					targetTitle: duplicatePub.title,
					targetDoi: trimmed,
					relationType: 'supplement',
					targetPubId: duplicatePub.id,
					targetPubSlug: duplicatePub.slug,
				});
			} else if (duplicateCollection) {
				issues.push({
					type: 'internal_not_deposited',
					message: `ARK "${trimmed}" is already assigned to a collection/issue ("${duplicateCollection.title}").`,
					edgeId: `self-dup-col-${pub.id}`,
					targetTitle: duplicateCollection.title,
					targetDoi: trimmed,
					relationType: 'supplement',
				});
			}
		}
	}

	const [edges, inboundEdges] = await Promise.all([
		PubEdge.findAll({
			where: { pubId },
			include: getPubEdgeIncludes({ includeTargetPub: true, includeCommunityForPubs: true }),
		}),
		PubEdge.findAll({
			where: { targetPubId: pubId },
			include: getPubEdgeIncludes({ includePub: true, includeCommunityForPubs: true }),
		}),
	]);

	const [edgeIssues, inboundIssues] = await Promise.all([
		Promise.all(
			(edges as PubEdgeWithRelations[]).map((edge) => checkEdgeForIssues(edge, false)),
		),
		Promise.all(
			(inboundEdges as PubEdgeWithRelations[]).map((edge) => checkEdgeForIssues(edge, true)),
		),
	]);

	return [
		...issues,
		...edgeIssues.filter((issue): issue is RelationshipIssue => issue !== null),
		...inboundIssues.filter((issue): issue is RelationshipIssue => issue !== null),
	];
};
