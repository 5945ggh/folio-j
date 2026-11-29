import "./settings-refresh.css";
import { useQuery } from "@tanstack/react-query";
import { useSearchParams } from "react-router";
import { AnkiSettings } from "../anki/AnkiSettings";
import { InlineError, Shell } from "../Shared";
import { DeviceSpeechSettings } from "../speech";
import { AppearanceSettings } from "../theme/AppearanceSettings";
import { TranslationSettingsSection } from "../translation/TranslationSettings";
import { getProviders, getSettings, settingsKeys } from "./api";
import { DataLocationSettings } from "./DataLocationSettings";
import { DictionarySettings } from "./DictionarySettings";
import { LearningSettings } from "./LearningSettings";
import { MediaToolsSettings } from "./MediaToolsSettings";
import { ModelDefaults } from "./ModelDefaults";
import { PermissionSettings } from "./PermissionSettings";
import { ProviderSettings } from "./ProviderSettings";
import { RunHistory } from "./RunHistory";
import { SettingsDraftProvider } from "./SettingsForms";
import {
	SettingsLink as Link,
	SettingsReadingReturn,
} from "./SettingsNavigation";

export function SettingsPage() {
	const [searchParams] = useSearchParams();
	const section = searchParams.get("section");
	const models =
		section === "models" || section === "providers" || section === "history";
	const permissions = section === "permissions";
	const history = section === "history";
	const translation = section === "translation";
	const speech = section === "speech";
	const appearance = section === "appearance";
	const dictionary = section === "dictionary";
	const dataLocation = section === "data-location";
	const mediaTools = section === "media-tools";
	const anki = section === "anki";
	const learning =
		!models &&
		!permissions &&
		!translation &&
		!speech &&
		!appearance &&
		!dictionary &&
		!dataLocation &&
		!mediaTools &&
		!anki;
	const services = section === "providers";
	const needsSettings = learning || permissions || section === "models";
	const settings = useQuery({
		queryKey: settingsKeys.settings,
		queryFn: getSettings,
		enabled: needsSettings,
	});
	const providers = useQuery({
		queryKey: settingsKeys.providers,
		queryFn: getProviders,
		enabled: models,
		refetchInterval: (query) =>
			query.state.data?.some((provider) =>
				provider.models.some((model) =>
					[model.text_verification, model.stream_verification].some(
						(run) => run?.status === "queued" || run?.status === "running",
					),
				),
			)
				? 1500
				: false,
	});
	return (
		<Shell className="library-a1 settings-page">
			<SettingsDraftProvider>
				<header className="settings-topbar">
					<h1>设置</h1>
					<SettingsReadingReturn />
				</header>
				<nav className="settings-tabs" aria-label="设置分类">
					<Link
						to="/settings?section=learning"
						aria-current={learning ? "page" : undefined}
					>
						学习偏好
					</Link>
					<Link
						to="/settings?section=models"
						aria-current={models ? "page" : undefined}
					>
						模型与服务
					</Link>
					<Link
						to="/settings?section=appearance"
						aria-current={appearance ? "page" : undefined}
					>
						外观
					</Link>
					<Link
						to="/settings?section=permissions"
						aria-current={permissions ? "page" : undefined}
					>
						对话与权限
					</Link>
					<Link
						to="/settings?section=dictionary"
						aria-current={dictionary ? "page" : undefined}
					>
						词典
					</Link>
					<Link
						to="/settings?section=translation"
						aria-current={translation ? "page" : undefined}
					>
						翻译
					</Link>
					<Link
						to="/settings?section=speech"
						aria-current={speech ? "page" : undefined}
					>
						朗读设置
					</Link>
					<Link
						to="/settings?section=data-location"
						aria-current={dataLocation ? "page" : undefined}
					>
						数据目录
					</Link>
					<Link
						to="/settings?section=media-tools"
						aria-current={mediaTools ? "page" : undefined}
					>
						媒体工具
					</Link>
					<Link
						to="/settings?section=anki"
						aria-current={anki ? "page" : undefined}
					>
						Anki
					</Link>
				</nav>
				<div className="settings-content">
					{anki ? (
						<AnkiSettings />
					) : mediaTools ? (
						<MediaToolsSettings />
					) : dataLocation ? (
						<DataLocationSettings />
					) : dictionary ? (
						<DictionarySettings />
					) : history ? (
						<>
							<ModelSettingsNavigation services />
							<Link
								className="settings-back-link"
								to="/settings?section=providers"
							>
								← 返回模型服务
							</Link>
							<div className="settings-page-head">
								<h2>验证记录</h2>
								<p>查看模型连接验证的运行状态与结果。</p>
							</div>
							<RunHistory providers={providers.data} />
						</>
					) : (
						<>
							{!learning && !translation && (
								<div className="settings-page-head">
									<h2>
										{appearance
											? "外观"
											: speech
												? "朗读设置"
												: permissions
													? "对话与权限"
													: "模型与服务"}
									</h2>

									<p>
										{appearance
											? "设置应用界面的浅色或深色外观。"
											: speech
												? "选择当前浏览器提供的日语语音。"
												: permissions
													? "设置新对话中 AI 修改讲解时的默认权限。"
													: "选择默认模型并管理模型服务。"}
									</p>
								</div>
							)}
							{models && <ModelSettingsNavigation services={services} />}
							{needsSettings && settings.isPending && (
								<p className="settings-loading" role="status">
									正在加载设置…
								</p>
							)}
							{needsSettings && settings.isError && (
								<section className="settings-state">
									<InlineError error={settings.error} />
									<button
										className="settings-button secondary"
										type="button"
										onClick={() => void settings.refetch()}
									>
										重试
									</button>
								</section>
							)}
							{appearance && <AppearanceSettings />}
							{translation && <TranslationSettingsSection />}
							{speech && <DeviceSpeechSettings />}
							{learning && settings.data && (
								<LearningSettings settings={settings.data} />
							)}
							{permissions && settings.data && (
								<PermissionSettings settings={settings.data} />
							)}
							{models && (
								<>
									{providers.isPending && (
										<p className="settings-loading" role="status">
											正在加载模型服务…
										</p>
									)}
									{providers.isError && (
										<section className="settings-state">
											<InlineError error={providers.error} />
											<button
												className="settings-button secondary"
												type="button"
												onClick={() => void providers.refetch()}
											>
												重试
											</button>
										</section>
									)}
									{providers.data &&
										(services ? (
											<>
												<ProviderSettings providers={providers.data} />
												<div className="settings-tools-footer">
													<Link to="/settings?section=history">
														查看验证记录 →
													</Link>
												</div>
											</>
										) : (
											<ModelDefaults
												settings={settings.data}
												providers={providers.data}
											/>
										))}
								</>
							)}
						</>
					)}
					<footer className="settings-license settings-hint">
						<p>Copyright (C) 2026 Folio-J contributors</p>
						<p>
							Folio-J 按 AGPL-3.0-or-later
							授权，可依协议修改和再分发，不提供任何担保。
						</p>
						<p>
							<a
								href="https://github.com/5945ggh/folio-j"
								target="_blank"
								rel="noreferrer"
							>
								项目源码
							</a>
							{" · "}
							<a
								href="https://www.gnu.org/licenses/agpl-3.0.html"
								target="_blank"
								rel="noreferrer"
							>
								许可证全文
							</a>
						</p>
					</footer>
				</div>
			</SettingsDraftProvider>
		</Shell>
	);
}

function ModelSettingsNavigation({ services }: { services: boolean }) {
	return (
		<nav className="settings-subnav" aria-label="模型与服务分类">
			<Link
				to="/settings?section=models"
				aria-current={!services ? "page" : undefined}
			>
				默认模型
			</Link>
			<Link
				to="/settings?section=providers"
				aria-current={services ? "page" : undefined}
			>
				模型服务
			</Link>
		</nav>
	);
}
