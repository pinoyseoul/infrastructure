import { Op } from 'sequelize';

import { getOrStartExportTask } from 'server/export/queries';
import { Collection, Export, Pub, Release } from 'server/models';
import {
	checkObraaConnection,
	syncCollectionToObraa,
	syncPubToObraa,
	tombstoneInObraa,
} from 'server/utils/obraa';
import { getBestDownloadUrl } from 'utils/pub/downloads';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const getArgValue = (args: string[], flag: string): string | undefined => {
	const idx = args.indexOf(flag);
	if (idx >= 0 && idx + 1 < args.length) {
		return args[idx + 1];
	}
	return undefined;
};

const run = async () => {
	const args = process.argv.slice(3);
	const isCheck = args.includes('--check');
	const isBackfill = args.includes('--backfill');
	const isDryRun = args.includes('--dry-run');
	const ensurePdf = args.includes('--ensure-pdf');
	const collectionsOnly = args.includes('--collections-only');
	const pubSlugFilter = getArgValue(args, '--pub');
	const tombstonePid = getArgValue(args, '--tombstone');
	const tombstoneReason =
		getArgValue(args, '--reason') || 'Withdrawn by repository administrator.';

	if (!isCheck && !isBackfill && !tombstonePid) {
		console.log(
			[
				'Usage: pnpm run tools-prod obraaSync -- [options]',
				'  --check                             Verify OBRAA API connection (/api/partner/whoami)',
				'  --backfill [--dry-run] [--pub slug] Sync released Pubs & public Collections with PIDs',
				'  --ensure-pdf                        With --backfill, queue PDF export for any Pub missing a PDF (auto-syncs with SHA-256 on completion)',
				'  --collections-only                  With --backfill, sync public Collections only',
				'  --tombstone <pid> [--reason "..."]  Permanently tombstone a PID in OBRAA',
			].join('\n'),
		);
		process.exit(0);
	}

	if (isCheck) {
		const res = await checkObraaConnection();
		console.log(JSON.stringify(res, null, 2));
		process.exit(res.ok ? 0 : 1);
	}

	if (tombstonePid) {
		const res = await tombstoneInObraa(tombstonePid, tombstoneReason);
		console.log(JSON.stringify(res, null, 2));
		process.exit(res.status === 'failed' ? 1 : 0);
	}

	if (isBackfill) {
		const totals = {
			created: 0,
			updated: 0,
			unchanged: 0,
			'dry-run': 0,
			skipped: 0,
			failed: 0,
		};

		if (!collectionsOnly) {
			const pubs = (await Pub.findAll({
				where: {
					doi: { [Op.and]: [{ [Op.ne]: null }, { [Op.ne]: '' }] },
					...(pubSlugFilter ? { slug: pubSlugFilter } : {}),
				},
				include: [
					{ model: Release, as: 'releases', required: true, attributes: ['id', 'historyKey'] },
					{ model: Export, as: 'exports', required: false, attributes: ['format', 'historyKey', 'url'] },
				],
				attributes: ['id', 'slug', 'doi', 'downloads'],
				order: [['createdAt', 'ASC']],
			})) as any[];

			console.log(
				`[obraaSync] Found ${pubs.length} released Pub(s) with PIDs (dryRun=${isDryRun}, ensurePdf=${ensurePdf})`,
			);
			for (const pub of pubs) {
				if (ensurePdf && !isDryRun && !getBestDownloadUrl(pub, 'pdf')) {
					const latestHistoryKey = (pub.releases || []).reduce(
						(max: number, r: any) => Math.max(max, r.historyKey),
						-1,
					);
					if (latestHistoryKey >= 0) {
						await getOrStartExportTask({
							pubId: pub.id,
							format: 'pdf',
							historyKey: latestHistoryKey,
						});
						totals.skipped += 1;
						console.log(
							`  pub/${pub.slug} (${pub.doi}) -> queued PDF export (will auto-sync with SHA-256 on completion)`,
						);
						await sleep(150);
						continue;
					}
				}
				const outcome = await syncPubToObraa(pub.id, {
					dryRun: isDryRun,
					allowMissingPdf: !ensurePdf,
				});
				totals[outcome.status] = (totals[outcome.status] || 0) + 1;
				console.log(
					`  pub/${pub.slug} (${pub.doi}) -> ${outcome.status}${outcome.sha256 ? ` [sha256:${outcome.sha256.slice(0, 12)}...]` : ''}${outcome.reason ? ` (${outcome.reason})` : ''}`,
				);
				await sleep(150);
			}
		}

		if (!pubSlugFilter) {
			const collections = await Collection.findAll({
				where: {
					isPublic: true,
					doi: { [Op.and]: [{ [Op.ne]: null }, { [Op.ne]: '' }] },
				},
				attributes: ['id', 'slug', 'doi'],
				order: [['createdAt', 'ASC']],
			});

			console.log(
				`[obraaSync] Found ${collections.length} public Collection(s) with PIDs (dryRun=${isDryRun})`,
			);
			for (const col of collections) {
				const outcome = await syncCollectionToObraa(col.id, { dryRun: isDryRun });
				totals[outcome.status] = (totals[outcome.status] || 0) + 1;
				console.log(
					`  collection/${col.slug} (${col.doi}) -> ${outcome.status}${outcome.reason ? ` (${outcome.reason})` : ''}`,
				);
				await sleep(150);
			}
		}

		console.log('[obraaSync] Summary:', JSON.stringify(totals));
		process.exit(totals.failed > 0 ? 1 : 0);
	}
};

run().catch((err) => {
	console.error('[obraaSync] Fatal error:', err);
	process.exit(1);
});
