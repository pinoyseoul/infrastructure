import Cite from 'citation-js';

import * as types from 'types';
import { canonicalPubUrl as pubUrl } from 'utils/canonicalUrls';
import { type CitationStyleKind, renderJournalCitationForCitations } from 'utils/citations';
import getCollectionDoi from 'utils/collections/getCollectionDoi';
import { getPrimaryCollection } from 'utils/collections/primary';
import { getAllPubContributors } from 'utils/contributors';
import { getPubPublishedDate } from 'utils/pub/pubDates';

const getDatePartsObject = (date) => ({
	'date-parts': [date.getFullYear(), date.getMonth() + 1, date.getDate()],
});

const collectionKindToCitationJSPart = (kind) =>
	({
		book: 'chapter',
		conference: 'paper-conference',
		issue: 'article-journal',
	})[kind] || 'article-journal';

const getCollectionLevelData = (collection) => {
	if (!collection) {
		return { type: 'article-journal' };
	}
	const { kind, title } = collection;
	const metadata = collection.metadata || {};
	const useCollectionTitle = collection.kind !== 'issue';
	// An issue can belong to a different journal than the community's.
	const issueJournalTitle: string | undefined =
		kind === 'issue' && typeof metadata.journalTitle === 'string'
			? metadata.journalTitle.trim() || undefined
			: undefined;
	return {
		type: collectionKindToCitationJSPart(kind),
		...(useCollectionTitle && { 'container-title': title }),
		...(issueJournalTitle ? { 'container-title': issueJournalTitle } : {}),
		containerDoi: getCollectionDoi(collection),
		ISBN: metadata.isbn,
		ISSN: metadata.issn || metadata.printIssn || metadata.electronicIssn,
		edition: metadata.edition,
		volume: metadata.volume,
		issue: metadata.issue,
	};
};

const getContributorName = (attribution: types.Attribution, index, arr, hideNonAuthors = false) =>
	(types.isCollectionAttribution(attribution) || types.isPubAttribution(attribution)) &&
	(hideNonAuthors ? attribution.isAuthor : true) &&
	attribution.user
		? { given: attribution.user.firstName, family: attribution.user.lastName }
		: {};

export const generateCitationHtml = async (
	pubData: types.SanitizedPubData,
	communityData: types.Community,
	citationStyle: CitationStyleKind,
) => {
	// TODO: We need to set the updated times properly, which are likely stored in firebase.
	const pubIssuedDate = getPubPublishedDate(pubData);
	const pubLink = pubUrl(communityData, pubData);
	const primaryCollection = getPrimaryCollection(pubData.collectionPubs);
	const authors = getAllPubContributors(pubData, 'author').map((contributor, index, array) =>
		getContributorName(contributor, index, array, true),
	);
	const authorEntry = authors.length ? { author: authors } : {};

	const editors = getAllPubContributors(pubData, 'editor').map(getContributorName);
	const editorEntry = editors.length ? { editor: editors } : {};

	const illustrators = getAllPubContributors(pubData, 'illustrator').map(getContributorName);
	const illustratorEntry = illustrators.length ? { illustrator: illustrators } : {};

	const translators = getAllPubContributors(pubData, 'Translator').map(getContributorName);
	const translatorEntry = translators.length ? { translator: translators } : {};

	const collectionEditors = getAllPubContributors(pubData, 'Series Editor').map(
		getContributorName,
	);
	const collectionEditorEntry = collectionEditors.length
		? { 'collection-editor': collectionEditors }
		: {};

	const chairs = getAllPubContributors(pubData, 'Chair').map(getContributorName);
	const chairEntry = chairs.length ? { chair: chairs } : {};

	const commonData = {
		// @ts-expect-error ts-migrate(2783) FIXME: 'type' is specified more than once, so this usage ... Remove this comment to see the full error message
		type: 'article-journal',
		title: pubData.title,
		...authorEntry,
		...editorEntry,
		...illustratorEntry,
		...collectionEditorEntry,
		...chairEntry,
		...translatorEntry,
		...renderJournalCitationForCitations(
			primaryCollection?.kind,
			communityData.citeAs,
			communityData.title,
		),
		...getCollectionLevelData(primaryCollection),
		publisher: communityData.publishAs || '',
	};

	/* Set the user agent with a mailto for polite scholarly metadata resolution. */
	Cite.util.setUserAgent(
		'OpenScience.ph (https://openscience.ph; mailto:support@openscience.ph) Citation.js/0.7.11',
	);

	const rawIdentifier = (pubData.doi || '').trim();
	const cleanDoi = rawIdentifier
		.replace(/^(https?:\/\/)?(dx\.)?doi\.org\//i, '')
		.replace(/^doi:\s*/i, '')
		.trim();
	const cleanArk = rawIdentifier
		.replace(/^(https?:\/\/)?(n2t\.net\/)?/i, '')
		.trim();

	const isDoi = cleanDoi.startsWith('10.');
	const isArk = cleanArk.startsWith('ark:');
	const isHttpUrl = rawIdentifier.startsWith('http://') || rawIdentifier.startsWith('https://');

	let citationUrl = pubLink;
	if (isArk) {
		citationUrl = `https://n2t.net/${cleanArk}`;
	} else if (isDoi) {
		citationUrl = `https://doi.org/${cleanDoi}`;
	} else if (isHttpUrl) {
		citationUrl = rawIdentifier;
	}

	// Only allow containerDoi to act as a DOI fallback if it is an actual 10. Crossref DOI
	const rawContainerDoi = (((commonData as any).containerDoi as string) || '').trim();
	const isContainerCrossrefDoi =
		rawContainerDoi.startsWith('10.') || rawContainerDoi.includes('doi.org/10.');
	const cleanContainerDoi = rawContainerDoi
		.replace(/^(https?:\/\/)?(dx\.)?doi\.org\//i, '')
		.replace(/^doi:\s*/i, '');

	const pubCiteObject = await Cite.async({
		...commonData,
		DOI: isDoi ? cleanDoi : (!isArk && isContainerCrossrefDoi ? cleanContainerDoi : null),
		// An issue's own ISSN wins, as in Crossref deposits.
		ISSN:
			primaryCollection?.metadata?.electronicIssn ||
			primaryCollection?.metadata?.printIssn ||
			communityData.electronicIssn ||
			communityData.printIssn ||
			(commonData as any).ISSN ||
			null,
		issued: pubIssuedDate && [getDatePartsObject(pubIssuedDate)],
		note: isArk ? `Archival Identifier: ${cleanArk}` : (isDoi ? `DOI: ${cleanDoi}` : (isHttpUrl ? `Identifier: ${rawIdentifier}` : pubLink)),
		URL: citationUrl,
	});
	return {
		pub: {
			default: pubCiteObject
				.format('bibliography', {
					format: 'html',
					template: citationStyle,
					lang: 'en-US',
				})
				.replace(/\n/gi, ''),
			apa: pubCiteObject
				.format('bibliography', { format: 'html', template: 'apa-7', lang: 'en-US' })
				.replace(/\n/gi, ''),
			harvard: pubCiteObject
				.format('bibliography', { format: 'html', template: 'harvard', lang: 'en-US' })
				.replace(/\n/gi, ''),
			vancouver: pubCiteObject
				.format('bibliography', { format: 'html', template: 'vancouver', lang: 'en-US' })
				.replace(/\n/gi, ''),
			bibtex: pubCiteObject.format('bibtex'),
		},
	};
};
