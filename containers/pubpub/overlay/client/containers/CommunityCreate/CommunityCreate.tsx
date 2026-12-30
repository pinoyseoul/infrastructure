import type { CommunityTemplate, Org } from 'types';

import React, { useEffect, useRef, useState } from 'react';

import { Button, Callout, Checkbox, Classes, NonIdealState } from '@blueprintjs/core';

import { apiFetch } from 'client/utils/apiFetch';
import { Altcha, ColorInput, GridWrapper, Honeypot, ImageUpload, InputField } from 'components';
import { usePageContext } from 'utils/hooks';
import { slugifyString } from 'utils/strings';

import TemplatePicker, { CLONE_MARKER } from './TemplatePicker';
import './communityCreate.scss';

import { communityUrl } from 'utils/canonicalUrls';

// Donorbox widget removed in compliance with Diamond Open Access policy

const CommunityCreatedView = ({ subdomain, orgName }: { subdomain: string; orgName?: string }) => {
	const url = communityUrl({ subdomain });

	return (
		<div className="community-created-layout">
			<div className="community-created-text">
				<h1>Journal Created!</h1>
				{orgName ? (
					<p>
						Your journal space has been created and approved as part of the{' '}
						<strong>{orgName}</strong> institutional portal. You can start using it right away.
					</p>
				) : (
					<p>
						Your journal space has been successfully initialized. You can now configure
						editorial board permissions, customize your journal crest, and prepare initial publications.
					</p>
				)}
				<a
					href={url}
					className={`${Classes.BUTTON} ${Classes.INTENT_PRIMARY} ${Classes.LARGE} continue-button`}
				>
					Continue to your journal
				</a>
			</div>
		</div>
	);
};

type Props = {
	orgData?: Org | null;
	templates?: CommunityTemplate[];
	orgCommunities?: { id: string; title: string; subdomain: string; avatar?: string | null }[];
};

const OrgBrandedHeader = ({ org }: { org: Org }) => {
	const accentDark = org.accentColorDark || '#2D2E2F';
	const accentLight = org.accentColorLight || '#FFFFFF';
	return (
		<div className="org-branded-header" style={{ backgroundColor: accentDark }}>
			<div className="org-branded-header-inner">
				<a
					href={`/org/${org.slug}`}
					className="org-branded-back"
					style={{ color: accentLight }}
				>
					<span className="back-arrow">←</span>
					{org.avatar && <img className="org-branded-avatar" src={org.avatar} alt="" />}
					<span className="org-branded-name">{org.title}</span>
				</a>
			</div>
		</div>
	);
};

const CommunityCreate = (props: Props) => {
	const { orgData, templates = [], orgCommunities = [] } = props;
	const { loginData, locationData } = usePageContext();
	const altchaRef = useRef<import('components').AltchaRef>(null);
	const orgSlug = orgData?.slug || locationData?.query?.org || null;
	const [subdomain, setSubdomain] = useState('');
	const [title, setTitle] = useState('');
	const [description, setDescription] = useState('');
	const [heroLogo, setHeroLogo] = useState('');
	const [accentColorDark, setAccentColorDark] = useState('#2D2E2F');
	const [accentColorLight, setAccentColorLight] = useState('#FFFFFF');
	const [acceptTerms, setAcceptTerms] = useState(false);
	const [createIsLoading, setCreateIsLoading] = useState(false);
	const [createError, setCreateError] = useState<string | undefined>(undefined);
	const [isCreated, setIsCreated] = useState(false);
	const [selectedTemplateId, setSelectedTemplateId] = useState<string | null>(null);
	const [cloneCommunityId, setCloneCommunityId] = useState<string | null>(null);

	const hasOrg = !!orgData;
	const orgAccentDark = orgData?.accentColorDark || '#2D2E2F';

	const onCreateSubmit = async (evt: React.FormEvent<HTMLFormElement>) => {
		evt.preventDefault();
		setCreateIsLoading(true);
		if (!acceptTerms) return false;

		const formData = new FormData(evt.currentTarget);
		const honeypot = (formData.get('website') as string) ?? '';
		const payload = {
			subdomain,
			title,
			description,
			headerLogo: heroLogo,
			heroLogo,
			accentColorLight,
			accentColorDark,
			_honeypot: honeypot,
		};
		const altchaPayload = await altchaRef.current?.verify();
		if (!altchaPayload) {
			setCreateIsLoading(false);
			return;
		}

		const templateIdToUse = selectedTemplateId === CLONE_MARKER ? null : selectedTemplateId;

		try {
			await apiFetch.post<string>('/api/communities', {
				...payload,
				altcha: altchaPayload,
				...(orgSlug ? { orgSlug } : {}),
				...(templateIdToUse ? { templateId: templateIdToUse } : {}),
				...(selectedTemplateId === CLONE_MARKER && cloneCommunityId
					? { cloneCommunityId }
					: {}),
			});
			setCreateIsLoading(false);
			setIsCreated(true);
		} catch (error) {
			setCreateIsLoading(false);
			if (error instanceof Error) {
				setCreateError(error.message);
			} else if (typeof error === 'string') {
				setCreateError(error);
			} else {
				setCreateError('Error Creating Journal');
			}
			return;
		}
	};
	const onSubdomainChange = (evt) => {
		setSubdomain(slugifyString(evt.target.value));
	};

	const onTitleChange = (evt) => {
		setTitle(evt.target.value);
	};

	const onDescriptionChange = (evt) => {
		setDescription(evt.target.value.substring(0, 280).replace(/\n/g, ' '));
	};

	const onHeroHeaderLogoChange = (val) => {
		setHeroLogo(val);
	};

	return (
		<div id="community-create-container" className={hasOrg ? 'org-branded' : ''}>
			{hasOrg && <OrgBrandedHeader org={orgData!} />}
			<GridWrapper containerClassName={isCreated ? undefined : hasOrg ? 'wide' : 'small'}>
				{!loginData.id && (
					<NonIdealState
						title="To create your journal, create an account or login."
						// @ts-expect-error ts-migrate(2322) FIXME: Type '{ title: string; visual: string; action: Ele... Remove this comment to see the full error message
						visual="error"
						action={
							<a
								href={`/login?redirect=/community/create${orgSlug ? `?org=${orgSlug}` : ''}`}
								className={Classes.BUTTON}
							>
								Login or Signup
							</a>
						}
					/>
				)}
				{loginData.id && isCreated && (
					<CommunityCreatedView subdomain={subdomain} orgName={orgData?.title} />
				)}
				{loginData.id && !isCreated && (
					<div className={hasOrg ? 'org-create-layout' : ''}>
						<div className={hasOrg ? 'org-create-left' : ''}>
							<h1>{hasOrg ? <>Create a New Journal</> : 'Create Journal'}</h1>
							{hasOrg && (
								<div
									className="org-context-banner"
									style={{ borderLeftColor: orgAccentDark }}
								>
									{orgData!.avatar && (
										<img
											className="org-context-avatar"
											src={orgData!.avatar}
											alt=""
										/>
									)}
									<div className="org-context-text">
										<span className="org-context-label">Creating within</span>
										<strong className="org-context-name">
											{orgData!.title}
										</strong>
									</div>
								</div>
							)}
							{hasOrg ? (
								<p>
									Journals created under an institution are automatically
									approved and publicly visible. Basic information about your
									journal will be visible to institutional administrators, and
									you can disconnect your journal from the institution at any
									time. By creating this journal, you agree to our{' '}
									<a href="/legal/terms">Terms of Service</a> and{' '}
									<a href="/legal/aup">Acceptable Use Policy</a>.
								</p>
							) : (
								<p>
									New journals are currently subject to approval for compliance
									with our <a href="/legal/terms">Terms of Service</a> and{' '}
									<a href="/legal/aup">Acceptable Use Policy</a>. Before approval,
									all features and functionality are available, but only logged in
									Members will be able to view the journal. When you're ready
									for your journal to be publicly visible, you can request
									approval from within the journal.
								</p>
							)}
							{(hasOrg || templates.length > 0) && (
								<TemplatePicker
									templates={templates}
									selectedTemplateId={selectedTemplateId}
									onSelect={setSelectedTemplateId}
									orgCommunities={orgCommunities}
									cloneEnabled={
										orgData?.communityCloneAccess !== 'off' &&
										orgCommunities.length > 0
									}
									cloneCommunityId={cloneCommunityId}
									onCloneCommunitySelect={setCloneCommunityId}
								/>
							)}
						</div>
						<div className={hasOrg ? 'org-create-right' : ''}>
							{hasOrg && (
								<h2 className="org-create-form-heading">Journal Details</h2>
							)}
							<form onSubmit={onCreateSubmit}>
								<Honeypot name="website" />
								<InputField
									label="URL"
									isRequired={true}
									value={subdomain}
									onChange={onSubdomainChange}
									helperText={`https://${subdomain || '[URL]'}.openscience.ph`}
									error={
										createError
											? createError === 'URL already used'
												? 'URL already in use by another journal'
												: 'Error Creating Journal'
											: undefined
									}
								/>
								<InputField
									label="Title"
									isRequired={true}
									value={title}
									onChange={onTitleChange}
								/>
								<InputField
									label="Description"
									isTextarea={true}
									value={description}
									onChange={onDescriptionChange}
									helperText={`${description.length}/280 characters`}
								/>
								{selectedTemplateId ? (
									<Callout
										intent="none"
										icon="info-sign"
										style={{ marginBottom: 16 }}
									>
										{selectedTemplateId === CLONE_MARKER
											? 'The journal logo and accent colors will be copied from the selected journal.'
											: 'The journal logo and accent colors will be set by the selected template.'}
									</Callout>
								) : (
									<>
										<ImageUpload
											htmlFor="large-header-logo-upload"
											label="Journal Logo"
											defaultImage={heroLogo}
											height={60}
											width={150}
											onNewImage={onHeroHeaderLogoChange}
											helperText="Used on the landing page. Suggested height: 200px"
										/>
										<InputField label="Light Accent Color">
											<ColorInput
												value={accentColorLight}
												onChange={(val) => {
													setAccentColorLight(val.hex);
												}}
											/>
										</InputField>
										<InputField label="Dark Accent Color">
											<ColorInput
												value={accentColorDark}
												onChange={(val) => {
													setAccentColorDark(val.hex);
												}}
											/>
										</InputField>
									</>
								)}
								<InputField>
									<Checkbox
										checked={acceptTerms}
										onChange={() => {
											setAcceptTerms(!acceptTerms);
										}}
									>
										I have read and agree to the OpenScience.ph{' '}
										<a href="/legal/terms" target="_blank">
											Terms of Service
										</a>{' '}
										and{' '}
										<a href="/legal/privacy" target="_blank">
											Privacy Policy
										</a>
										.
									</Checkbox>
								</InputField>
								<Altcha ref={altchaRef} auto="onload" />
								<Button
									name="create"
									type="submit"
									className={`${Classes.BUTTON} ${Classes.INTENT_PRIMARY} create-account-button`}
									text="Create Journal"
									disabled={
										!subdomain ||
										!title ||
										!acceptTerms ||
										(selectedTemplateId === CLONE_MARKER && !cloneCommunityId)
									}
									loading={createIsLoading}
								/>
								{createError && createError !== 'URL already used' && (
									<p className="error-message">{createError}</p>
								)}
							</form>
						</div>
					</div>
				)}
			</GridWrapper>
		</div>
	);
};

export default CommunityCreate;
