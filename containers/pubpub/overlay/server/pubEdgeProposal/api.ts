import { Router } from 'express';

import { ForbiddenError } from 'server/utils/errors';
import { wrap } from 'server/wrap';
import { extractDoiFromUrl, isDoi } from 'utils/crossref/parseDoi';
import { parseUrl } from 'utils/urls';

import {
	createPubEdgeProposalFromArbitraryUrl,
	createPubEdgeProposalFromCrossrefDoi,
	getPubDataFromArk,
	getPubDataFromUrl,
} from './queries';

export const router = Router();

const ARK_EXACT_REGEX = /^ark:(\/)?([0-9]+)\/([a-zA-Z0-9_.\-/]+)$/i;
const ARK_IN_URL_REGEX = /\/(ark:\/?[0-9]+\/[a-zA-Z0-9_.\-]+)/i;

router.get(
	'/api/pubEdgeProposal',
	wrap(async (req, res) => {
		if (!req.user?.id) {
			throw new ForbiddenError();
		}
		const { object } = req.query;
		const objectStr = typeof object === 'string' ? object.trim() : '';
		const url = parseUrl(objectStr);

		let edge = null;

		if (ARK_EXACT_REGEX.test(objectStr)) {
			const normalizedArk = objectStr.replace(/^ark:\//i, 'ark:').toLowerCase();
			const pub = await getPubDataFromArk(normalizedArk);
			if (pub) {
				// @ts-expect-error ts-migrate(2322) FIXME: Type '{ targetPub: any; }' is not assignable to ty...
				edge = { targetPub: pub };
			} else {
				// @ts-expect-error ts-migrate(2322) FIXME: Type '{ externalPublication: any; } | null' is not...
				edge = await createPubEdgeProposalFromArbitraryUrl(`https://n2t.net/${normalizedArk}`);
			}
		} else if (url) {
			const arkMatch = url.pathname.match(ARK_IN_URL_REGEX);
			const pub = arkMatch
				? (await getPubDataFromArk(arkMatch[1])) || (await getPubDataFromUrl(url, req.user.id))
				: await getPubDataFromUrl(url, req.user.id);

			if (pub) {
				// @ts-expect-error ts-migrate(2322) FIXME: Type '{ targetPub: any; }' is not assignable to ty... Remove this comment to see the full error message
				edge = { targetPub: pub };
			} else {
				const doi = extractDoiFromUrl(url);

				if (doi) {
					// @ts-expect-error ts-migrate(2322) FIXME: Type '{ externalPublication: { avatar: null; contr... Remove this comment to see the full error message
					edge = await createPubEdgeProposalFromCrossrefDoi(doi);
				} else {
					// @ts-expect-error ts-migrate(2322) FIXME: Type '{ externalPublication: any; } | null' is not... Remove this comment to see the full error message
					edge = await createPubEdgeProposalFromArbitraryUrl(url.toString());
				}
			}
		} else if (isDoi(objectStr)) {
			// @ts-expect-error ts-migrate(2322) FIXME: Type '{ externalPublication: { avatar: null; contr... Remove this comment to see the full error message
			edge = await createPubEdgeProposalFromCrossrefDoi(objectStr);
		}

		return res.status(200).json(edge);
	}),
);
