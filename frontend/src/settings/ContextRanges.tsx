import type { BudgetField } from "./context-copy-draft";

const directions = [
	{
		title: "前文",
		sentences: "before_sentences",
		characters: "before_characters",
	},
	{
		title: "后文",
		sentences: "after_sentences",
		characters: "after_characters",
	},
] as const;

export function ContextRanges({
	fields,
	onChange,
	onBlur,
}: {
	fields: Record<BudgetField, string | number>;
	onChange: (key: BudgetField, input: HTMLInputElement) => void;
	onBlur: () => void;
}) {
	return (
		<>
			<h3 className="learning-range-heading">前后文范围</h3>
			<div className="learning-context-ranges">
				{directions.map(({ title, sentences, characters }) => (
					<fieldset className="settings-group" key={title}>
						<legend>{title}</legend>
						{(
							[
								[sentences, "句数上限"],
								[characters, "字符上限"],
							] as const
						).map(([key, label]) => (
							<label className="settings-field" key={key}>
								{label}
								<input
									type="number"
									required
									min={0}
									max={100000}
									step={1}
									value={Number.isNaN(fields[key]) ? "" : fields[key]}
									onChange={(event) => onChange(key, event.target)}
									onBlur={onBlur}
								/>
							</label>
						))}
					</fieldset>
				))}
			</div>
			<p className="settings-hint">
				前文和后文分别受句数和字符上限限制，设为 0
				则不附带该侧（字符数包含空格和标点）。
			</p>
		</>
	);
}
