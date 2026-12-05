export function SettingsPath({ path }: { path: string }) {
	const parts = path.split(path.startsWith("/") ? /(?<=\/)/ : /(?<=[\\/])/);
	return (
		<code className="settings-path" dir="ltr">
			{parts.map((part, index) => (
				<span key={parts.slice(0, index + 1).join("")}>{part}</span>
			))}
		</code>
	);
}
