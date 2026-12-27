import type { DefinitelyHas } from 'types';

import { Router } from 'express';
import queryString, { type ParsedQuery } from 'query-string';
import { Op } from 'sequelize';

import { Collection, Community, Pub, Release } from 'server/models';
import { handleErrors } from 'server/utils/errors';
import { redirectUncached } from 'server/utils/redirectUncached';
import { hostIsValid } from 'server/utils/routes';

export const router = Router();

const getParams = (req) => {
	return {
		slug: req.params.slug.toLowerCase(),
		versionNumber: req.params.versionNumber,
		manageMode: req.params.manageMode,
	};
};

/* Redirect /pub/slug paths on www.pubpub.org */
router.get('/pub/:slug', async (req, res, next) => {
	if (!hostIsValid(req, 'pubpub')) {
		return next();
	}
	try {
		const cleanSlug = req.params.slug
			.replace(/_/gi, '-')
			.replace(/^(j1|journal)\/?/, '')
			.toLowerCase();
		const pubData = (await Pub.findOne({
			/* The replace statement is to capture v3 pub slug conventions */
			where: { slug: cleanSlug },
			attributes: ['id'],
			include: [{ model: Community, as: 'community', attributes: ['subdomain', 'domain'] }],
		})) as DefinitelyHas<Pub, 'community'>;
		if (pubData) {
			const baseDomain = process.env.BASE_DOMAIN || 'openscience.ph';
			const newDomain = pubData.community.domain
				? pubData.community.domain
				: `${pubData.community.subdomain}.${baseDomain}`;
			return redirectUncached(res, `https://${newDomain}/pub/${cleanSlug}`);
		}
		return next();
	} catch (err) {
		return handleErrors(req, res, next)(err);
	}
});

/* Redirect /pub/slug paths on communities to appropriate release or draft */
router.get('/pub/:slug', async (req, res, next) => {
	if (!hostIsValid(req, 'community')) {
		return next();
	}
	try {
		const { slug } = getParams(req);
		const prefix = `/pub/${slug}`;
		const pubData = await Pub.findOne({
			where: { slug },
			attributes: ['id'],
			include: [{ model: Release, as: 'releases' }],
		});
		if (!pubData) {
			throw new Error('Pub Not Found');
		}

		const baseUrl =
			pubData.releases && pubData.releases.length
				? `${prefix}/release/${pubData.releases.length}`
				: `${prefix}/draft`;

		const redirectUrl = queryString.stringifyUrl({
			url: baseUrl,
			query: req.query as ParsedQuery,
		});
		return res.redirect(redirectUrl);
	} catch (err) {
		return handleErrors(req, res, next)(err);
	}
});

/* Resolve Archival Resource Keys (e.g. /ark:14373/j1ykzenf63 or /ark:/14373/c1preprints)
 * Supports RFC 9043 inflections:
 *   ?info or ??  -> ERC (Electronic Resource Citation) + persistence commitment statement (text/plain)
 *   ?            -> ERC (Electronic Resource Citation) brief metadata only (text/plain)
 */
router.get(/^\/ark:(\/)?([0-9]+)\/([a-zA-Z0-9_\-\.]+)/i, async (req, res, next) => {
	try {
		const naan = req.params[1];
		const name = req.params[2];
		const modernArk = `ark:${naan}/${name}`.toLowerCase();
		const legacyArk = `ark:/${naan}/${name}`.toLowerCase();

		// Detect ARK inflections: ?info / ?? -> ERC + persistence commitment, ? -> ERC metadata only
		const rawQueryIndex = req.originalUrl.indexOf('?');
		const rawQuery = rawQueryIndex >= 0 ? req.originalUrl.slice(rawQueryIndex) : '';
		const isCommitmentInflection = rawQuery === '??' || rawQuery === '?info';
		const isErcInflection = rawQuery === '?';

		/* 1. Try resolving an Article (Pub) */
		const pubData = (await Pub.findOne({
			where: {
				[Op.or]: [
					{ doi: { [Op.iLike]: modernArk } },
					{ doi: { [Op.iLike]: legacyArk } },
				],
			},
			attributes: ['id', 'slug', 'title', 'customPublishedAt', 'createdAt'],
			include: [{ model: Community, as: 'community', attributes: ['subdomain', 'domain', 'title', 'publishAs'] }],
		})) as DefinitelyHas<Pub, 'community'>;

		const baseDomain = process.env.BASE_DOMAIN || 'openscience.ph';

		if (pubData) {
			const targetDomain = pubData.community.domain
				? pubData.community.domain
				: `${pubData.community.subdomain}.${baseDomain}`;
			const targetUrl = `https://${targetDomain}/pub/${pubData.slug}`;
			const resolvedNaan = modernArk.match(/^ark:(\d+)\//i)?.[1] || 'unknown';
			const steward = pubData.community.publishAs || pubData.community.title || 'OpenScience.ph';

			if (isCommitmentInflection) {
				const whenDate = (pubData.customPublishedAt || pubData.createdAt)
					? new Date(pubData.customPublishedAt || pubData.createdAt).toISOString().slice(0, 10)
					: '(:unav)';
				res.setHeader('Content-Type', 'text/plain; charset=utf-8');
				return res.status(200).send(
					[
						'erc:',
						`who: ${pubData.community.title || 'OpenScience.ph'}`,
						`what: ${pubData.title || 'Untitled Article'}`,
						`when: ${whenDate}`,
						`where: ${targetUrl}`,
						`ark: ${modernArk}`,
						'',
						'erc-support:',
						`who: ${steward} | NAAN ${resolvedNaan}`,
						'what: Permanent scholarly article archival and open resolution commitment',
						'when: 2026',
						`where: ${targetUrl}`,
						`policy: ${steward} commits to long-term persistence and open resolution of works assigned under NAAN ${resolvedNaan}.`,
					].join('\n'),
				);
			}

			if (isErcInflection) {
				const whenDate = (pubData.customPublishedAt || pubData.createdAt)
					? new Date(pubData.customPublishedAt || pubData.createdAt).toISOString().slice(0, 10)
					: '(:unav)';
				res.setHeader('Content-Type', 'text/plain; charset=utf-8');
				return res.status(200).send(
					[
						'erc:',
						`who: ${pubData.community.title || 'OpenScience.ph'}`,
						`what: ${pubData.title || 'Untitled Article'}`,
						`when: ${whenDate}`,
						`where: ${targetUrl}`,
						`ark: ${modernArk}`,
					].join('\n'),
				);
			}

			return res.redirect(302, targetUrl);
		}

		/* 2. Try resolving a Collection / Issue */
		const collectionData = (await Collection.findOne({
			where: {
				[Op.or]: [
					{ doi: { [Op.iLike]: modernArk } },
					{ doi: { [Op.iLike]: legacyArk } },
					{ 'metadata.doi': { [Op.iLike]: modernArk } },
					{ 'metadata.doi': { [Op.iLike]: legacyArk } },
				],
			},
			attributes: ['id', 'slug', 'title', 'createdAt'],
			include: [{ model: Community, as: 'community', attributes: ['subdomain', 'domain', 'title', 'publishAs'] }],
		})) as DefinitelyHas<Collection, 'community'>;

		if (collectionData) {
			const targetDomain = collectionData.community.domain
				? collectionData.community.domain
				: `${collectionData.community.subdomain}.${baseDomain}`;
			const targetUrl = `https://${targetDomain}/${collectionData.slug}`;
			const resolvedNaan = modernArk.match(/^ark:(\d+)\//i)?.[1] || 'unknown';
			const steward = collectionData.community.publishAs || collectionData.community.title || 'OpenScience.ph';

			if (isCommitmentInflection) {
				const whenDate = collectionData.createdAt
					? new Date(collectionData.createdAt).toISOString().slice(0, 10)
					: '(:unav)';
				res.setHeader('Content-Type', 'text/plain; charset=utf-8');
				return res.status(200).send(
					[
						'erc:',
						`who: ${collectionData.community.title || 'OpenScience.ph'}`,
						`what: ${collectionData.title || 'Untitled Collection'}`,
						`when: ${whenDate}`,
						`where: ${targetUrl}`,
						`ark: ${modernArk}`,
						'',
						'erc-support:',
						`who: ${steward} | NAAN ${resolvedNaan}`,
						'what: Permanent scholarly issue/collection archival and open resolution commitment',
						'when: 2026',
						`where: ${targetUrl}`,
						`policy: ${steward} commits to long-term persistence and open resolution of collections assigned under NAAN ${resolvedNaan}.`,
					].join('\n'),
				);
			}

			if (isErcInflection) {
				const whenDate = collectionData.createdAt
					? new Date(collectionData.createdAt).toISOString().slice(0, 10)
					: '(:unav)';
				res.setHeader('Content-Type', 'text/plain; charset=utf-8');
				return res.status(200).send(
					[
						'erc:',
						`who: ${collectionData.community.title || 'OpenScience.ph'}`,
						`what: ${collectionData.title || 'Untitled Collection'}`,
						`when: ${whenDate}`,
						`where: ${targetUrl}`,
						`ark: ${modernArk}`,
					].join('\n'),
				);
			}

			return res.redirect(302, targetUrl);
		}

		return next();
	} catch (err) {
		return handleErrors(req, res, next)(err);
	}
});

/* Redirect legacy /pub/slug/branch routes */
router.get(
	['/pub/:slug/branch/:branchShortId', '/pub/:slug/branch/:branchShortId/:versionNumber'],
	async (req, res, next) => {
		if (!hostIsValid(req, 'community')) {
			return next();
		}
		try {
			const { slug, versionNumber } = getParams(req);
			const prefix = `/pub/${slug}`;
			const pubData = await Pub.findOne({
				where: { slug },
				attributes: ['id', 'slug', 'viewHash', 'editHash'],
			});

			if (!pubData) {
				throw new Error('Pub Not Found');
			}

			const baseUrl = versionNumber
				? `${prefix}/release/${parseInt(versionNumber, 10)}`
				: prefix;

			const redirectUrl = queryString.stringifyUrl({
				url: baseUrl,
				query: req.query as ParsedQuery,
			});
			return res.redirect(redirectUrl);
		} catch (err) {
			return handleErrors(req, res, next)(err);
		}
	},
);

/* Redirect /pub/slug/manage  */
router.get(['/pub/:slug/manage/', '/pub/:slug/manage/:manageMode'], async (req, res, next) => {
	if (!hostIsValid(req, 'community')) {
		return next();
	}
	try {
		const { slug, manageMode } = getParams(req);
		const modeString = manageMode ? `/${manageMode}` : '';
		return res.redirect(`/dash/pub/${slug}/settings${modeString}`);
	} catch (err) {
		return handleErrors(req, res, next)(err);
	}
});
