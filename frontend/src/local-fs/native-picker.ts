import { useMutation } from "@tanstack/react-query";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useLocation } from "react-router";
import { api } from "../api/client";
import type { paths } from "../api/schema";
import { requireData } from "../content";
import { directoryFromPath } from "./paths";

type PickInput =
	paths["/api/local-fs/pick"]["post"]["requestBody"]["content"]["application/json"];

const directoryKey = "folio-j:local-fs:last-directory";

function lastDirectory() {
	try {
		return localStorage.getItem(directoryKey) || undefined;
	} catch {
		return undefined;
	}
}

function rememberDirectory(directory: string) {
	try {
		localStorage.setItem(directoryKey, directory);
	} catch {
		// The picker still works if browser storage is unavailable.
	}
}

export function useNativePicker<Target extends string>(
	scope: string | boolean,
	onSelect: (target: Target, path: string) => void,
) {
	const location = useLocation();
	const apply = useRef(onSelect);
	const active = useRef<{ target: Target; controller: AbortController } | null>(
		null,
	);
	const [feedback, setFeedback] = useState<{
		target: Target;
		error: Error | null;
	} | null>(null);
	const { mutateAsync } = useMutation({
		mutationFn: async ({
			body,
			signal,
		}: {
			body: PickInput;
			signal: AbortSignal;
		}) => {
			signal.throwIfAborted();
			const { data, error, response } = await api.POST("/api/local-fs/pick", {
				body,
				signal,
			});
			return requireData(data, error, response.status);
		},
		gcTime: 0,
		networkMode: "always",
		retry: false,
	});
	const cancel = useCallback((target?: Target) => {
		if (
			active.current &&
			(target === undefined || active.current.target === target)
		) {
			active.current.controller.abort();
			active.current = null;
		}
		setFeedback((current) =>
			target === undefined || current?.target === target ? null : current,
		);
	}, []);
	useLayoutEffect(() => {
		apply.current = onSelect;
	}, [onSelect]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: Navigation and target changes independently invalidate an active picker.
	useLayoutEffect(() => {
		const leave = () => cancel();
		setFeedback(null);
		window.addEventListener("pagehide", leave);
		return () => {
			window.removeEventListener("pagehide", leave);
			active.current?.controller.abort();
			active.current = null;
		};
	}, [scope, location.key, cancel]);

	async function pick(target: Target, input: PickInput) {
		if (active.current) return;
		const controller = new AbortController();
		active.current = { target, controller };
		setFeedback({ target, error: null });
		try {
			const result = await mutateAsync({
				body: { ...input, initial_path: input.initial_path || lastDirectory() },
				signal: controller.signal,
			});
			if (active.current?.controller !== controller) return;
			setFeedback(null);
			if (result.status === "selected" && result.path) {
				rememberDirectory(
					input.mode === "directory"
						? result.path
						: directoryFromPath(result.path),
				);
				apply.current(target, result.path);
			}
		} catch (error) {
			if (active.current?.controller !== controller) return;
			setFeedback({
				target,
				error:
					error instanceof Error ? error : new Error("无法打开系统选择窗口。"),
			});
		} finally {
			if (active.current?.controller === controller) active.current = null;
		}
	}

	return {
		pick,
		cancel,
		pending: feedback !== null && feedback.error === null,
		errorFor: (target: Target) =>
			feedback?.target === target ? feedback.error : null,
	};
}
