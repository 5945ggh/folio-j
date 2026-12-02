export function ReadingNavigationIcon({
	name,
}: {
	name: "home" | "back" | "settings";
}) {
	return (
		<svg
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.6"
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
		>
			{name === "home" ? (
				<path d="m3 10 9-7 9 7M5 9v12h5v-7h4v7h5V9" />
			) : name === "back" ? (
				<path d="m14 6-6 6 6 6" />
			) : (
				<>
					<path d="m9.5 3-.6 2.2-2 .9-2-.6-2.5 4.3L4 11.4v2.2l-1.6 1.6L5 19.5l2-.6 2 .9.6 2.2h5l.6-2.2 2-.9 2 .6 2.5-4.3-1.6-1.6v-2.2l1.6-1.6L19 5.5l-2 .6-2-.9-.5-2.2z" />
					<circle cx="12" cy="12.5" r="3" />
				</>
			)}
		</svg>
	);
}
