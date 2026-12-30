import type { CustomScripts, InitialData } from 'types';

import React from 'react';

import classNames from 'classnames';
import path from 'path';

import App from 'containers/App/App';
import { escapeStyleContent } from 'utils/escapeStyle';

const manifest = require(
	path.join(
		__dirname,
		__dirname.includes('dist') ? '../..' : '.',
		'../dist/client/manifest.json',
	),
);

type OwnProps = {
	chunkName: string;
	initialData: any;
	viewData?: any;
	headerComponents: any[];
	customScripts?: CustomScripts;
	bodyClassPrefix?: string;
};

const defaultProps = {
	viewData: {},
	bodyClassPrefix: '',
};
const polyfills = [
	'default',
	'fetch',
	'HTMLCanvasElement.prototype.toBlob',
	'Node.prototype.contains',
	'Array.prototype.find',
	'Array.from',
	'Number.isNaN',
	'Object.assign',
	'Object.entries',
	'Object.values',
	'Promise',
	'requestIdleCallback',
	'String.prototype.includes',
	'URL',
	'URLSearchParams',
].join(',');

type Props = OwnProps & typeof defaultProps;

const getActiveSlugClassName = (initialData: InitialData, viewData?: any) => {
	if (viewData?.pageData?.slug) {
		return `active-page-${viewData.pageData.slug}`;
	}
	const activeTarget = initialData?.scopeData?.elements?.activeTarget;
	if (activeTarget && 'slug' in activeTarget) {
		return `active-${initialData.scopeData.elements.activeTargetType}-${activeTarget.slug}`;
	}
	return '';
};

const getUserClassName = (initialData: InitialData): string[] => {
	const classes: string[] = [];
	if (initialData.loginData.id) {
		classes.push('user-logged-in');
	}
	if (initialData.scopeData.activePermissions.activePermission) {
		classes.push('user-member');
		classes.push(`user-permission-${initialData.scopeData.activePermissions.activePermission}`);
	}
	return classes;
};

const Html = (props: Props) => {
	const { customScripts } = props;
	const getPath = (chunkName, extension) => {
		return `${manifest[`${chunkName}.${extension}`]}`;
	};

	return (
		<html lang="en">
			<head>
				<meta charSet="utf-8" />
				{props.headerComponents}
				<meta
					name="viewport"
					content="width=device-width, initial-scale=1, shrink-to-fit=no"
				/>
				{process.env.GOOGLE_SITE_VERIFICATION && (
					<meta
						name="google-site-verification"
						content={process.env.GOOGLE_SITE_VERIFICATION}
					/>
				)}
				{/* <link rel="stylesheet" type="text/css" href={getPath('vendor', 'css')} /> */}
				<link rel="preconnect" href="https://fonts.googleapis.com" />
				<link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
				<link
					rel="stylesheet"
					href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=Plus+Jakarta+Sans:wght@600;700;800&display=swap"
				/>
				<link
					rel="stylesheet"
					href={
						process.env.FONTS_CSS_URL ||
						'https://assets.pubpub.org/_fonts/8da286c6/fonts.css'
					}
				/>
				<link rel="stylesheet" type="text/css" href={getPath('main', 'css')} />
				{props.initialData?.locationData?.isBasePubPub && (
					<style
						id="os-portal-parity"
						type="text/css"
						dangerouslySetInnerHTML={{
							__html: `
								.header-component.base-pubpub {
									background: #0a192f !important;
									border-bottom: 1px solid rgba(255, 255, 255, 0.12) !important;
									box-shadow: 0 4px 20px rgba(0, 0, 0, 0.35) !important;
								}
								.header-component.base-pubpub .main {
									height: 56px !important;
									min-height: 56px !important;
									display: flex !important;
									align-items: center !important;
									padding: 0 !important;
								}
								.header-component.base-pubpub .main .container,
								.header-component.base-pubpub .main .grid-wrapper {
									max-width: 1240px !important;
									width: 100% !important;
									margin: 0 auto !important;
									padding: 0 15px !important;
									height: 56px !important;
									display: flex !important;
									align-items: center !important;
								}
								.header-component.base-pubpub .main .main-content {
									width: 100% !important;
									height: 56px !important;
									display: flex !important;
									align-items: center !important;
									justify-content: space-between !important;
									padding: 0 !important;
								}
								.header-component.base-pubpub .logo-wrapper {
									line-height: normal !important;
									display: inline-flex !important;
									align-items: center !important;
								}
								.header-component.base-pubpub .logo-wrapper img {
									height: 28px !important;
									width: 28px !important;
									object-fit: contain !important;
								}
								.header-component.base-pubpub .global-controls-component {
									height: 56px !important;
									display: flex !important;
									align-items: center !important;
								}
								.header-component.base-pubpub .global-controls-component .bp3-button.bp3-minimal,
								.header-component.base-pubpub .global-controls-component a.bp3-button.bp3-minimal {
									font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif !important;
									font-size: 14px !important;
									font-weight: 500 !important;
									color: #cbd5e1 !important;
									height: 56px !important;
									line-height: 56px !important;
									padding: 0 15px !important;
									border-radius: 0 !important;
									background: transparent !important;
									box-shadow: none !important;
									transition: all 0.15s ease !important;
								}
								.header-component.base-pubpub .global-controls-component .bp3-button.bp3-minimal:hover,
								.header-component.base-pubpub .global-controls-component a.bp3-button.bp3-minimal:hover {
									color: #ffffff !important;
									background: rgba(255, 255, 255, 0.08) !important;
								}
								.header-component.base-pubpub .global-controls-component .bp3-button .bp3-button-text {
									color: inherit !important;
								}
								.os-portal-footer {
									font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif !important;
								}
								.os-portal-footer h4 {
									font-family: 'Plus Jakarta Sans', 'Inter', sans-serif !important;
								}
							`,
						}}
					/>
				)}
				{customScripts?.css && (
					<style
						type="text/css"
						dangerouslySetInnerHTML={{ __html: escapeStyleContent(customScripts.css) }}
					/>
				)}
				<link
					rel="search"
					type="application/opensearchdescription+xml"
					title={props.initialData.communityData.title}
					href="/opensearch.xml"
				/>
			</head>
			<body
				className={classNames(
					props.bodyClassPrefix && `${props.bodyClassPrefix}-body-wrapper`,
					getActiveSlugClassName(props.initialData, props.viewData),
					getUserClassName(props.initialData),
				)}
			>
				{/* This script tag is here to prevent FOUC in Firefox: https://stackoverflow.com/questions/21147149/flash-of-unstyled-content-fouc-in-firefox-only-is-ff-slow-renderer */}
				<script>0</script>
				<div id="root">
					<App
						initialData={props.initialData}
						viewData={props.viewData}
						chunkName={props.chunkName}
					/>
				</div>
				<script
					id="initial-data"
					type="text/plain"
					data-json={JSON.stringify(props.initialData)}
				/>
				<script
					id="view-data"
					type="text/plain"
					data-json={JSON.stringify(props.viewData)}
				/>
				<script
					id="chunk-name"
					type="text/plain"
					data-json={JSON.stringify(props.chunkName)}
				/>
				<script src={getPath('vendor', 'js')} />
				<script src={getPath('main', 'js')} />
				{customScripts?.js && (
					<script
						type="text/javascript"
						dangerouslySetInnerHTML={{ __html: customScripts.js }}
					/>
				)}
			</body>
		</html>
	);
};
Html.defaultProps = defaultProps;
export default Html;
