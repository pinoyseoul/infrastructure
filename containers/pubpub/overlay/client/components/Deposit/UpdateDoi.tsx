import React from 'react';

import { Button, FormGroup, InputGroup, Intent } from '@blueprintjs/core';

import { doiUrl } from 'utils/canonicalUrls';
import { isDoi } from 'utils/crossref/parseDoi';
import './updateDoi.scss';

type Props = {
	loading?: boolean;
	editable?: boolean;
	doiPrefix: string;
	doiSuffix: string;
	onUpdate(doiSuffix: string): void;
	onGenerate(): void;
	onDelete(): void;
	onSave(): void;
};

const isValidIdentifier = (value: string) => {
	const trimmed = value.trim();
	return /^ark:\/?\d+\/[a-zA-Z0-9_.\-/]+$/i.test(trimmed) || isDoi(trimmed);
};

export function UpdateDoi(props: Props) {
	const doi = `${props.doiPrefix}/${props.doiSuffix}`;

	let helperText = '';
	let intent: Intent = Intent.NONE;

	if (props.doiSuffix && !isValidIdentifier(doi)) {
		helperText = 'Invalid identifier';
		intent = Intent.DANGER;
	}

	if (props.editable === false) {
		if (!props.doiSuffix) {
			return null;
		}
		return (
			<p>
				{doi.startsWith('ark:') ? 'ARK' : 'DOI'}:{' '}
				<a className="doi-link" href={doiUrl(doi)}>
					{doi}
				</a>
			</p>
		);
	}

	return (
		<FormGroup
			label="Identifier Suffix"
			intent={intent}
			helperText={helperText}
			className="update-doi"
		>
			<InputGroup
				placeholder="Enter an identifier suffix..."
				value={props.doiSuffix}
				onChange={(event) => props.onUpdate(event.target.value)}
				leftElement={<span className="doi-prefix">{props.doiPrefix}/</span>}
			/>
			<Button
				text="Update Suffix"
				loading={props.loading}
				disabled={!props.doiSuffix}
				onClick={props.onSave}
				intent={Intent.SUCCESS}
			/>
			<Button text="Generate Suffix" onClick={props.onGenerate} />
			<Button
				text="Delete"
				disabled={!props.doiSuffix}
				onClick={props.onDelete}
				intent={Intent.DANGER}
			/>
		</FormGroup>
	);
}
