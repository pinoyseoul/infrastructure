import type { DefinitelyHas, DocJson, Pub, SubmissionStatus } from 'types';

import React from 'react';

import { AnchorButton, Button, Tooltip } from '@blueprintjs/core';

import { apiFetch } from 'client/utils/apiFetch';
import { ConfirmDialog, DialogLauncher, PubReleaseDialog } from 'components';
import { pubUrl } from 'utils/canonicalUrls';
import { usePageContext } from 'utils/hooks';

import VerdictDialog from './VerdictDialog';

import './arbitrationMenu.scss';

type Props = {
	article: DefinitelyHas<Pub, 'submission'>;
	onDeletePub: () => unknown;
	onJudgePub: (status: SubmissionStatus) => unknown;
};

const ArbitrationMenu = (props: Props) => {
	const { communityData } = usePageContext();
	return (
		<div className="arbitration-menu-component">
			<Tooltip content="Visit Article">
				<AnchorButton
					minimal
					icon="circle-arrow-right"
					href={pubUrl(communityData, props.pub)}
					target="_blank"
				/>
			</Tooltip>
			{props.pub.submission.status === 'accepted' && !props.pub.releases?.length && (
				<DialogLauncher
					renderLauncherElement={({ openDialog }) => (
						<Tooltip content="Release Article">
							<Button minimal small icon="document-share" onClick={openDialog} />
						</Tooltip>
					)}
				>
					{({ isOpen, onClose }) => (
						<PubReleaseDialog isOpen={isOpen} onClose={onClose} pub={props.pub} />
					)}
				</DialogLauncher>
			)}
			{[
				{
					presentTense: 'Decline',
					pastTense: 'declined',
					iconName: 'thumbs-down' as const,
				},
				{ presentTense: 'Accept', pastTense: 'accepted', iconName: 'endorsed' as const },
			].map(
				({ presentTense, pastTense, iconName }) =>
					props.pub.submission.status !== pastTense && (
						<DialogLauncher
							key={pastTense}
							renderLauncherElement={({ openDialog }) => (
								<Tooltip content={presentTense}>
									<Button minimal icon={iconName} onClick={openDialog} />
								</Tooltip>
							)}
						>
							{({ isOpen, onClose }) => (
								<VerdictDialog
									isOpen={isOpen}
									onClose={onClose}
									shouldOfferEmail={true}
									actionTitle={presentTense}
									completedName={pastTense}
									status={pastTense as SubmissionStatus}
									initialEmailText={
										props.pub.submission.submissionWorkflow?.[
											`${pastTense}Text`
										]
									}
									onSubmit={(
										customEmailText?: DocJson,
										shouldSendEmail?: boolean,
									) =>
										apiFetch.put('/api/submissions', {
											id: props.article.submission.id,
											status: pastTense,
											skipEmail: !shouldSendEmail,
											customEmailText:
												customEmailText ||
												props.pub.submission.submissionWorkflow?.[
													`${pastTense}Text`
												],
										})
									}
									onJudgePub={props.onJudgePub}
								/>
							)}
						</DialogLauncher>
					),
			)}
			<ConfirmDialog
				confirmLabel="Delete Article"
				title="Delete this Article?"
				text="If you delete this Article, it will be gone forever. Neither you nor its submitters will be able to access it."
				onConfirm={() =>
					apiFetch
						.delete('/api/pubs', { pubId: props.pub.id })
						.then(() => props.onDeletePub())
				}
			>
				{({ open }) => (
					<Tooltip content="Delete Article">
						<Button minimal icon="trash" onClick={open} />
					</Tooltip>
				)}
			</ConfirmDialog>
		</div>
	);
};
export default ArbitrationMenu;
