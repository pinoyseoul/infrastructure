/**
 * The inner bits 'n' pieces of the form that lets you edit structured collection metadata, i.e. to
 * create a collection that represents a structured collection of content like a journal issue or
 * book.
 */

import type { Collection } from 'types';

import * as React from 'react';

import {
	Button,
	ButtonGroup,
	Callout,
	FormGroup,
	InputGroup,
	NonIdealState,
	Tag,
} from '@blueprintjs/core';

import { apiFetch } from 'client/utils/apiFetch';
import { doiUrl } from 'utils/canonicalUrls';
import { enumerateMetadataFields, normalizeMetadataToKind } from 'utils/collections/metadata';
import { getSchemaForKind } from 'utils/collections/schemas';
import createDoi from 'utils/crossref/createDoi';

import './collectionMetadataEditor.scss';

type Props = {
	allowUpdateDoi?: boolean;
	collection: Collection;
	communityData: any;
	depositTarget?: any;
	onUpdateCollection: (update: Partial<Collection>) => unknown;
	onUpdatePersistedCollection?: (update: Partial<Collection>) => unknown;
};

const validateField = ({ type, value }) => !value || !type || type.validate(value);

type State = any;

class CollectionMetadataEditor extends React.Component<Props, State> {
	constructor(props: Props) {
		super(props);
		const initialMetadata = this.normalizeMetadata(props.collection.metadata || {});
		this.state = {
			metadata: initialMetadata,
			isGettingDoi: false,
			deposited: false,
			saved: false,
			isSettingExternalDoi: false,
			externalDoiValue: '',
		};
		this.handleInputChange = this.handleInputChange.bind(this);
		this.handleGetDoiClick = this.handleGetDoiClick.bind(this);
	}

	allFieldsValidate(metadata) {
		const {
			collection: { kind },
		} = this.props;
		const fields = enumerateMetadataFields(metadata, kind);
		return fields.reduce((value, nextField) => value && validateField(nextField), true);
	}

	normalizeMetadata(metadata) {
		const { collection, communityData } = this.props;
		return normalizeMetadataToKind(metadata, collection.kind, {
			community: communityData,
			collection,
		});
	}

	deriveInputValue(derive) {
		const { communityData: community, collection } = this.props;
		return derive({ community, collection });
	}

	handleGetDoiClick() {
		const { communityData, collection, onUpdateCollection } = this.props;
		this.setState({ isGettingDoi: true, deposited: false, saved: false });
		return apiFetch('/api/doi', {
			method: 'POST',
			body: JSON.stringify({
				target: 'collection',
				collectionId: collection.id,
				communityId: communityData.id,
			}),
		})
			.then(({ dois }) => {
				onUpdateCollection({ doi: dois.collection });
				this.setState({ isGettingDoi: false, deposited: true });
			})
			.catch(() => {
				this.setState({ isGettingDoi: false });
			});
	}

	persistCollectionDoi = async (doi: string | null) => {
		const { collection, communityData, onUpdateCollection, onUpdatePersistedCollection } =
			this.props;
		await apiFetch('/api/collections', {
			method: 'PUT',
			body: JSON.stringify({
				id: collection.id,
				communityId: communityData.id,
				doi,
			}),
		});
		if (onUpdatePersistedCollection) {
			onUpdatePersistedCollection({ doi });
		} else {
			await onUpdateCollection({ doi });
		}
	};

	handleAssignArk = async () => {
		const { collection, communityData, depositTarget, onUpdatePersistedCollection, onUpdateCollection } = this.props;
		const fallbackArk = createDoi(communityData, collection, depositTarget ?? undefined);
		this.setState({ isGettingDoi: true, deposited: false, saved: false });
		try {
			const result = await apiFetch('/api/doi', {
				method: 'POST',
				body: JSON.stringify({
					target: 'collection',
					communityId: communityData.id,
					collectionId: collection.id,
				}),
			});
			const assigned = result?.dois?.collection || fallbackArk;
			if (onUpdatePersistedCollection) {
				onUpdatePersistedCollection({ doi: assigned });
			} else {
				await onUpdateCollection({ doi: assigned });
			}
			this.setState({ isGettingDoi: false, deposited: true, saved: true });
		} catch (e) {
			this.setState({ isGettingDoi: false });
		}
	};

	handleRemoveArk = async () => {
		this.setState({ isGettingDoi: true, deposited: false, saved: false });
		try {
			await this.persistCollectionDoi(null);
			this.setState({ isGettingDoi: false, saved: true, externalDoiValue: '' });
		} catch (e) {
			this.setState({ isGettingDoi: false });
		}
	};

	handleSetExternalDoi = async () => {
		const { externalDoiValue } = this.state;
		if (!externalDoiValue || !externalDoiValue.trim()) return;
		let clean = externalDoiValue
			.trim()
			.replace(/^(https?:\/\/)?(dx\.)?doi\.org\//i, '')
			.replace(/^doi:\s*/i, '')
			.replace(/^(https?:\/\/)?n2t\.net\//i, '')
			.trim();
		if (/^ark:\//i.test(clean)) {
			clean = `ark:${clean.slice(5)}`;
		}
		this.setState({ isGettingDoi: true, deposited: false, saved: false });
		try {
			await this.persistCollectionDoi(clean);
			this.setState({ isGettingDoi: false, saved: true, isSettingExternalDoi: false });
		} catch (e) {
			this.setState({ isGettingDoi: false });
		}
	};

	handleInputChange(field, value, pattern) {
		const { onUpdateCollection } = this.props;
		const { metadata } = this.state;
		if (pattern && !new RegExp(pattern).test(value)) {
			return;
		}
		const nextMetadata = this.normalizeMetadata({
			...metadata,
			[field]: value,
		});
		this.setState({
			metadata: nextMetadata,
		});
		if (this.allFieldsValidate(nextMetadata)) {
			onUpdateCollection({ metadata: nextMetadata });
		}
	}

	componentDidUpdate() {}

	renderGetDoiButton() {
		const { collection } = this.props;
		const { isGettingDoi, isSettingExternalDoi, externalDoiValue } = this.state;

		if (collection.doi) {
			const isArk = collection.doi.startsWith('ark:');
			const isDoi = collection.doi.startsWith('10.');
			const resolverUrl = doiUrl(collection.doi);
			return (
				<div style={{ marginTop: '16px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
					<div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
						<Tag intent={isArk ? 'primary' : 'success'} round large>
							{isArk ? 'ARK' : isDoi ? 'DOI' : 'Identifier'}
						</Tag>
						<a
							href={resolverUrl}
							target="_blank"
							rel="noopener noreferrer"
							style={{ fontWeight: 600, fontSize: '15px' }}
						>
							{collection.doi}
						</a>
						<Button
							icon="trash"
							intent="danger"
							minimal
							loading={isGettingDoi}
							disabled={isGettingDoi}
							onClick={this.handleRemoveArk}
							title="Remove Persistent Identifier"
						>
							Remove
						</Button>
					</div>
				</div>
			);
		}

		return (
			<div style={{ marginTop: '16px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
				<ButtonGroup>
					<Button
						icon="barcode"
						intent="primary"
						loading={isGettingDoi}
						disabled={isGettingDoi}
						onClick={this.handleAssignArk}
					>
						Assign Persistent Identifier (ARK)
					</Button>
					<Button
						icon="link"
						minimal
						onClick={() =>
							this.setState({ isSettingExternalDoi: !isSettingExternalDoi })
						}
					>
						{isSettingExternalDoi ? 'Cancel' : 'Link External Identifier'}
					</Button>
				</ButtonGroup>

				{isSettingExternalDoi && (
					<div style={{ display: 'flex', gap: '8px', maxWidth: '450px' }}>
						<InputGroup
							placeholder="e.g. 10.xxxx/..., hdl:..., ark:..., or https://..."
							value={externalDoiValue}
							onChange={(e: any) =>
								this.setState({ externalDoiValue: e.target.value })
							}
							fill
						/>
						<Button
							intent="success"
							loading={isGettingDoi}
							disabled={!externalDoiValue.trim() || isGettingDoi}
							onClick={this.handleSetExternalDoi}
						>
							Save
						</Button>
					</div>
				)}
			</div>
		);
	}

	renderFieldRightElement(field) {
		const { name, defaultDerivedFrom, value } = field;
		const derivedHintValue = defaultDerivedFrom && this.deriveInputValue(defaultDerivedFrom);
		return (
			derivedHintValue && (
				<Button
					minimal
					icon="lightbulb"
					disabled={value === derivedHintValue}
					// @ts-expect-error ts-migrate(2554) FIXME: Expected 3 arguments, but got 2.
					onClick={() => this.handleInputChange(name, derivedHintValue)}
				>
					Use default
				</Button>
			)
		);
	}

	renderField(field) {
		const { name, label, derivedFrom, derivedLabelInfo, pattern, type, value } = field;
		const derivedValue = derivedFrom && this.deriveInputValue(derivedFrom);
		return (
			<FormGroup
				key={name}
				label={label}
				labelInfo={derivedValue ? derivedLabelInfo : type && type.labelInfo}
			>
				<InputGroup
					className="field"
					value={derivedValue || value || ''}
					onChange={(event) => this.handleInputChange(name, event.target.value, pattern)}
					intent={validateField(field) ? 'none' : 'danger'}
					rightElement={this.renderFieldRightElement(field)}
				/>
			</FormGroup>
		);
	}

	renderFields() {
		const { collection } = this.props;
		const { metadata } = this.state;
		const { kind } = collection;
		const fields = enumerateMetadataFields(metadata, kind);
		if (fields.length === 0) {
			return (
				<NonIdealState
					className="fields-empty-state"
					// @ts-expect-error ts-migrate(2322) FIXME: Type 'string' is not assignable to type 'false | E... Remove this comment to see the full error message
					icon={getSchemaForKind(kind).bpDisplayIcon || 'help'}
					title="This collection type has no metadata"
				/>
			);
		}
		return <div className="fields">{fields.map((field) => this.renderField(field))}</div>;
	}

	renderStatusMessage() {
		if (this.state.deposited) {
			return (
				<Callout intent="success" title="Success!">
					<p>Successfully submitted a DOI registration for this Collection.</p>
					<p>
						Registration may take a few hours to complete in Crossref&apos;s system. If
						DOI URLs do not work immediately, the registration is likely still
						processing.
					</p>
				</Callout>
			);
		}

		if (this.state.saved) {
			return (
				<Callout intent="success" title="Success!">
					<p>Successfully updated Collection persistent identifier & metadata.</p>
				</Callout>
			);
		}

		return null;
	}

	render() {
		return (
			<div className="dashboard-content_collection-metadata-editor">
				{this.renderFields()}
				{this.props.allowUpdateDoi !== false && (
					<ButtonGroup>{this.renderGetDoiButton()}</ButtonGroup>
				)}
				{this.renderStatusMessage()}
			</div>
		);
	}
}
export default CollectionMetadataEditor;
