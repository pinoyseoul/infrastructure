import { formatIssn } from './issnChecks';

/**
 * Local ARK Metadata & ISSN Quality Gate (ISO 3297 check-digit + ERC readiness).
 * Validates electronic/print ISSNs locally without calling Crossref, and attaches
 * non-blocking notes to `depositJson.issnNotes` when an ISSN is malformed or
 * core ERC metadata (journal title) is missing.
 */

export const clearIssnGateCache = () => {};

type IssnEntry = { '@media_type': string; '#text': string };

const isValidIso3297Issn = (raw: string): boolean => {
	const clean = raw.replace(/[^0-9Xx]/g, '').toUpperCase();
	if (clean.length !== 8) return false;
	let sum = 0;
	for (let i = 0; i < 7; i++) {
		const digit = Number(clean[i]);
		if (Number.isNaN(digit)) return false;
		sum += digit * (8 - i);
	}
	const remainder = sum % 11;
	const expected = remainder === 0 ? '0' : remainder === 1 ? 'X' : String(11 - remainder);
	return clean[7] === expected;
};

export const vetDepositIssns = async <T extends { deposit: any; issnNotes?: string[] }>(
	depositJson: T,
): Promise<T> => {
	const metadata = depositJson?.deposit?.doi_batch?.body?.journal?.journal_metadata;
	const entries: IssnEntry[] = metadata?.issn ?? [];
	const notes: string[] = [];

	if (metadata && !metadata.full_title?.trim()) {
		notes.push('Journal title is missing from metadata; ERC "who" will fall back to the platform name.');
	}

	if (entries.length) {
		const kept: IssnEntry[] = [];
		for (const entry of entries) {
			const issn = entry['#text'];
			const label = `${entry['@media_type']} ISSN ${formatIssn(issn)}`;
			if (!isValidIso3297Issn(issn)) {
				notes.push(
					`Left out ${label}: failed ISO 3297 ISSN check-digit validation. Verify the ISSN in Journal Settings.`,
				);
			} else {
				kept.push(entry);
			}
		}
		if (kept.length) {
			metadata.issn = kept;
		} else {
			delete metadata.issn;
		}
	}

	if (notes.length) {
		depositJson.issnNotes = notes;
	}
	return depositJson;
};
