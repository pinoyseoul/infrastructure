import { Router } from 'express';
import RSS from 'rss';

import { Community, Pub, Release } from 'server/models';
import { getCommunityRss } from 'server/rss/queries';
import { getInitialData } from 'server/utils/initData';
import { hostIsValid } from 'server/utils/routes';
import { wrap } from 'server/wrap';
import { canonicalPubUrl } from 'utils/canonicalUrls';

export const router = Router();

router.get(
	['/rss.xml', '/api/rss.xml'],
	wrap(async (req, res) => {
		if (hostIsValid(req, 'community')) {
			const { communityData } = await getInitialData(req);
			if (!communityData || communityData.cmsMode) {
				return res.sendStatus(404);
			}
			const xml = await getCommunityRss(communityData, req.query);
			res.header('Content-Type', 'application/xml; charset=utf-8');
			return res.status(200).send(xml);
		}

		// Base platform portal RSS feed (e.g., https://journals.openscience.ph/rss.xml)
		const pubs = await Pub.findAll({
			include: [
				{
					model: Release,
					as: 'releases',
					required: true,
					attributes: ['id', 'createdAt'],
				},
				{
					model: Community,
					as: 'community',
					required: true,
					attributes: ['id', 'subdomain', 'domain', 'title'],
				},
			],
			order: [['updatedAt', 'DESC']],
			limit: 50,
		});

		const baseUrl = process.env.APP_URL || 'https://journals.openscience.ph';
		const feed = new RSS({
			title: 'OpenScience.ph Journals',
			description: 'Latest publications on OpenScience.ph',
			feed_url: `${baseUrl}/rss.xml`,
			site_url: baseUrl,
			language: 'en',
			pubDate: new Date(),
			ttl: 60,
		});

		const items = (pubs as any[])
			.map((pub) => {
				const releaseDates = (pub.releases || [])
					.map((r: any) => new Date(r.createdAt).getTime())
					.filter((t: number) => !Number.isNaN(t));
				const pubDate = pub.customPublishedAt
					? new Date(pub.customPublishedAt)
					: releaseDates.length
						? new Date(Math.min(...releaseDates))
						: new Date(pub.createdAt);
				return { pub, pubDate };
			})
			.sort((a, b) => b.pubDate.getTime() - a.pubDate.getTime())
			.slice(0, 25);

		for (const { pub, pubDate } of items) {
			feed.item({
				title: pub.title,
				description: pub.description || '',
				url: canonicalPubUrl(pub.community, pub),
				guid: pub.id,
				date: pubDate,
				categories: pub.community?.title ? [pub.community.title] : [],
			});
		}

		res.header('Content-Type', 'application/xml; charset=utf-8');
		return res.status(200).send(feed.xml());
	}),
);
