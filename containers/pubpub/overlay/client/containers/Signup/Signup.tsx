import type { AltchaRef } from 'components';

import React, { useRef, useState } from 'react';

import { Button, Classes, NonIdealState } from '@blueprintjs/core';

import { apiFetch } from 'client/utils/apiFetch';
import { Altcha, GridWrapper, Honeypot, InputField } from 'components';
import { usePageContext } from 'utils/hooks';

import './signup.scss';

const Signup = () => {
	const { locationData, communityData } = usePageContext();
	const [email, setEmail] = useState('');
	const [isSuccessful, setIsSuccessful] = useState(false);
	const [postSignupIsLoading, setPostSignupIsLoading] = useState(false);
	const [postSignupError, setPostSignupError] = useState<string | undefined>(undefined);
	const altchaRef = useRef<AltchaRef>(null);

	const onSignupSubmit = async (evt: React.FormEvent<HTMLFormElement>) => {
		evt.preventDefault();
		// grab form data synchronously; currentTarget is nulled after the sync frame in react 16
		const formData = new FormData(evt.currentTarget);
		const confirmEmail = (formData.get('confirmEmail') as string | undefined) ?? '';
		setPostSignupIsLoading(true);
		setPostSignupError(undefined);
		try {
			const altchaPayload = await altchaRef.current?.verify();
			if (!altchaPayload) {
				throw new Error('Verification failed. Please try again.');
			}
			await apiFetch('/api/signup', {
				method: 'POST',
				body: JSON.stringify({
					_honeypot: confirmEmail,
					email: email.toLowerCase(),
					communityId: communityData.id,
					altcha: altchaPayload,
				}),
			});
			setPostSignupIsLoading(false);
			setIsSuccessful(true);
		} catch (err) {
			setPostSignupIsLoading(false);
			setPostSignupError(
				err instanceof Error ? err.message : 'Verification failed. Please try again.',
			);
		}
	};
	const handleResendEmail = async (evt: React.FormEvent<HTMLFormElement>) => {
		evt.preventDefault();
		setPostSignupIsLoading(true);
		setPostSignupError(undefined);
		try {
			await apiFetch('/api/signup', {
				method: 'POST',
				body: JSON.stringify({
					email: email.toLowerCase(),
					communityId: communityData.id,
					_honeypot: '',
					altcha: '',
				}),
			});
		} catch {
			// resend is best-effort
		} finally {
			setPostSignupIsLoading(false);
		}
	};

	const onEmailChange = (evt) => {
		setEmail(evt.target.value);
	};

	return (
		<div id="signup-container">
			<GridWrapper containerClassName="small">
				{!isSuccessful && (
					<div>
						<h1>Create Account</h1>
						{!locationData.isBasePubPub && (
							<p>
								Create an <a href="/">OpenScience.ph</a> account to participate in{' '}
								<b>{communityData.title}</b> and all other journals on
								OpenScience.ph.
							</p>
						)}
						<div className="os-orcid-login-container" style={{ margin: '20px 0 24px', textAlign: 'center' }}>
							<a
								href="/auth/orcid?returnTo=/"
								className="btn os-orcid-login-btn"
								style={{
									display: 'inline-flex',
									alignItems: 'center',
									justifyContent: 'center',
									gap: '12px',
									background: '#ffffff',
									border: '1.5px solid #A6CE39',
									color: '#1e293b',
									padding: '12px 20px',
									borderRadius: '8px',
									fontWeight: 600,
									fontSize: '14.5px',
									textDecoration: 'none',
									width: '100%',
									boxShadow: '0 1px 3px rgba(0,0,0,0.06)',
								}}
							>
								<img
									src="https://orcid.org/sites/default/files/images/orcid_16x16.png"
									alt="ORCID iD"
									style={{ width: '18px', height: '18px', display: 'block' }}
								/>
								<span>Continue with ORCID</span>
							</a>
							<p style={{ marginTop: '8px', fontSize: '12.5px', color: '#64748b' }}>
								One ORCID sign-in works across both openscience.ph and journals.openscience.ph.
							</p>
							<div style={{ display: 'flex', alignItems: 'center', margin: '18px 0 12px' }}>
								<div style={{ flex: 1, height: '1px', background: '#e2e8f0' }} />
								<span style={{ padding: '0 12px', color: '#64748b', fontSize: '13px', textTransform: 'uppercase', letterSpacing: '0.05em' }}>or</span>
								<div style={{ flex: 1, height: '1px', background: '#e2e8f0' }} />
							</div>
						</div>
						<form onSubmit={onSignupSubmit}>
							<InputField
								label="Email"
								placeholder="example@email.com"
								value={email}
								onChange={onEmailChange}
								error={postSignupError}
							/>
							<Honeypot name="confirmEmail" />
							<Altcha ref={altchaRef} auto="onload" />
							<Button
								name="signup"
								type="submit"
								className={`${Classes.BUTTON} ${Classes.INTENT_PRIMARY}`}
								text="Create Account"
								disabled={!email}
								loading={postSignupIsLoading}
							/>
						</form>
						<a href="/login" className="switch-message">
							Already have an OpenScience.ph account? Click to Login
						</a>
					</div>
				)}

				{isSuccessful && (
					<NonIdealState
						title="Signup Successful"
						description={
							<div className="success">
								<p>
									An email has been sent to <b>{email}</b>
								</p>
								<p>Follow the link in that email to create your account.</p>
							</div>
						}
						// @ts-expect-error ts-migrate(2322) FIXME: Type '{ title: string; description: Element; visua... Remove this comment to see the full error message
						visual="tick-circle"
						action={
							<form onSubmit={handleResendEmail}>
								<Button
									name="resendEmail"
									disabled={!altchaRef.current?.value}
									type="submit"
									className={Classes.BUTTON}
									text="Resend Email"
									loading={!altchaRef.current?.value || postSignupIsLoading}
								/>
								<Altcha ref={altchaRef} auto="onload" />
							</form>
						}
					/>
				)}
			</GridWrapper>
		</div>
	);
};

export default Signup;
