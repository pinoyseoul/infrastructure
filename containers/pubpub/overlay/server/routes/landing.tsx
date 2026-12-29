import React from 'react';

import { Router } from 'express';
import { Op } from 'sequelize';

import Html from 'server/Html';
import { Community, LandingPageFeature, ScopeSummary, SpamTag } from 'server/models';
import { handleErrors } from 'server/utils/errors';
import { getInitialData } from 'server/utils/initData';
import { hostIsValid } from 'server/utils/routes';
import { generateMetaComponents, renderToNodeStream } from 'server/utils/ssr';

export const router = Router();

const seededShuffle = <T,>(arr: T[], seed: number): T[] => {
	const shuffled = [...arr];
	let s = Math.abs(seed);
	for (let i = shuffled.length - 1; i > 0; i--) {
		s = (s * 1664525 + 1013904223) % 2147483648;
		const j = s % (i + 1);
		[shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
	}
	return shuffled;
};

router.get('/', (req, res, next) => {
	if (!hostIsValid(req, 'pubpub')) {
		return next();
	}

	const getActiveCommunities = Community.findAll({
		attributes: [
			'id',
			'subdomain',
			'domain',
			'title',
			'description',
			'avatar',
			'heroBackgroundImage',
			'heroBackgroundColor',
			'heroLogo',
			'accentColorLight',
			'accentColorDark',
			'headerLogo',
			'headerColorType',
			'isFeatured',
			'createdAt',
			'updatedAt',
		],
		include: [
			{
				model: SpamTag,
				as: 'spamTag',
				attributes: ['status'],
				required: false,
			},
			{
				model: ScopeSummary,
				as: 'scopeSummary',
				attributes: ['pubs', 'collections', 'discussions', 'reviews', 'submissions'],
				required: false,
			},
		],
		where: {
			[Op.or]: [{ spamTagId: null }, { '$spamTag.status$': 'confirmed-not-spam' }],
		},
	});

	const getPinnedFeatures = LandingPageFeature.findAll({
		where: { communityId: { [Op.ne]: null } },
		attributes: ['communityId', 'rank'],
		order: [['rank', 'ASC']],
		raw: true,
	}).catch(() => [] as Array<{ communityId: string | null; rank: string }>);

	return Promise.all([getInitialData(req), getActiveCommunities, getPinnedFeatures])
		.then(([initialData, activeCommunitiesData, pinnedFeatures]) => {
			const pinnedRank = new Map<string, number>();
			pinnedFeatures.forEach((f, idx) => {
				if (f.communityId && !pinnedRank.has(f.communityId)) {
					pinnedRank.set(f.communityId, idx);
				}
			});
			const communities = activeCommunitiesData
				.map((c) => {
					const json = c.toJSON() as any;
					const summary = json.scopeSummary || {};
					json.activityScore =
						(summary.pubs || 0) * 3 +
						(summary.discussions || 0) +
						(summary.collections || 0) * 2 +
						(summary.reviews || 0) +
						(summary.submissions || 0);
					return json;
				})
				.filter((c) => c.subdomain !== 'journals' && (c.isFeatured !== false || pinnedRank.has(c.id)))
				.sort((a, b) => b.activityScore - a.activityScore);

			const today = new Date();
			const daySeed =
				today.getFullYear() * 10000 + (today.getMonth() + 1) * 100 + today.getDate();
			const pinned = communities
				.filter((c) => pinnedRank.has(c.id))
				.sort((a, b) => (pinnedRank.get(a.id) ?? 0) - (pinnedRank.get(b.id) ?? 0));
			const rest = seededShuffle(
				communities.filter((c) => !pinnedRank.has(c.id)),
				daySeed,
			);
			const ordered = [...pinned, ...rest];

			return renderToNodeStream(
				res,
				<Html
					chunkName="Explore"
					initialData={initialData}
					viewData={{
						exploreData: {
							communities: ordered,
						},
					}}
					headerComponents={generateMetaComponents({
						initialData,
						title: 'OpenScience.ph Journals',
						description:
							'An open scholarship publishing commons stewarded by OBRA Incorporated in collaboration with Philippine higher education institutions.',
					})}
				/>,
			);
		})
		.catch(handleErrors(req, res, next));
});
