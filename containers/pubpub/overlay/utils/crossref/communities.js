export const PUBPUB_DOI_PREFIX =
	(typeof process !== 'undefined' && process.env?.ARK_DEFAULT_PREFIX) || 'ark:14373';

export const managedDoiPrefixes = [PUBPUB_DOI_PREFIX];

export const communityDoiOverrides = [];
