import type { paths } from "../src/api/schema";

type Operation = paths["/api/local-fs/pick"]["post"];
type PickInput = Operation["requestBody"]["content"]["application/json"];
type PickResult = Operation["responses"][200]["content"]["application/json"];

type PickCall = {
	input: PickInput;
	signal: AbortSignal;
	respond: (response: Response) => void;
};

export function nativePickerStub() {
	const calls: PickCall[] = [];
	return {
		calls,
		async request(request: Request) {
			const input: PickInput = await request.json();
			// Respond even after abort so tests exercise the caller's response guard.
			return new Promise<Response>((respond) => {
				calls.push({ input, signal: request.signal, respond });
			});
		},
		complete(call: PickCall, path: string | null) {
			const result: PickResult = {
				status: path === null ? "cancelled" : "selected",
				path,
			};
			call.respond(Response.json(result));
		},
		unavailable(call: PickCall) {
			call.respond(
				Response.json({ detail: "系统选择窗口不可用。" }, { status: 503 }),
			);
		},
	};
}
