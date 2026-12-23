import { Button, Card, Heading, Stack, Text } from "@earendil-works/elanor-react";
import { type AppProps, ErrorLine, useAction, useHeld, useMessages } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useEffectEvent, useState } from "react";
import { AgentQSnapshot, type AgentQSnapshotRow } from "./contract.ts";
import { messages } from "./messages.ts";

const NO_READ = [] as const;

export function AgentQScreen(_props: AppProps) {
	const { t } = useMessages(messages);
	const hold = useHeld(AgentQSnapshot, {}, NO_READ);
	const held = hold.kind === "ready" ? hold.held : undefined;
	const action = useAction(held);
	const [snapshot, setSnapshot] = useState<AgentQSnapshotRow | null>(null);
	const load = useEffectEvent(async () => {
		if (held === undefined) return;
		const result = await action.run((ctx) => held.plain.snapshot({}, ctx));
		if (result.kind === "done") setSnapshot(result.value);
	});
	useEffect(() => {
		if (held !== undefined && snapshot === null) void load();
	}, [held, snapshot]);
	if (hold.kind === "failed") return <ErrorLine text={hold.error} />;
	if (hold.kind === "unavailable") return <ErrorLine text={hold.why ?? t("unavailable")} />;
	return (
		<Stack gap="medium">
			<Stack direction="row" align="center" gap="small" wrap="wrap">
				<Heading level={2}>{t("title")}</Heading>
				<Button
					hierarchy="secondary"
					density="compact"
					pending={action.pending}
					disabled={held === undefined}
					onClick={() => void load()}
				>
					{t("refresh")}
				</Button>
			</Stack>
			<ErrorLine text={action.error} />
			{snapshot === null ? (
				<Text>{t("loading")}</Text>
			) : (
				<Stack gap="medium">
					<Card data-agentq-recommendations>
						<Stack gap="xSmall">
							<Text>
								<strong>{t("recommendationsTitle")}</strong>
							</Text>
							{snapshot.recommendations.length === 0 ? (
								<Text>{t("recommendationsEmpty")}</Text>
							) : (
								snapshot.recommendations.map((row) => (
									<Text key={row.tier} data-agentq-recommendation-tier={row.tier}>
										{row.tier}:{" "}
										{row.choice !== null
											? `${row.choice.id} via ${row.choice.pathName}${row.choice.headroomPct !== null ? ` (${t("capacityLeft", row.choice.headroomPct)})` : ""}${row.choice.effectiveCostPerMTok !== null ? ` · ${t("recommendationCost", row.choice.effectiveCostPerMTok)}` : ""}`
											: `${t("recommendationNone", row.rejectedCount)}${row.topRejection ? `, ${t("recommendationExample", row.topRejection)}` : ""}`}
									</Text>
								))
							)}
						</Stack>
					</Card>
					<Card data-agentq-queue>
						<Stack gap="xSmall">
							<Text>
								<strong>{t("queueTitle")}</strong>
							</Text>
							{!snapshot.queue.available ? (
								<Text>
									{snapshot.queue.error
										? `${t("queueUnavailable")} ${snapshot.queue.error}`
										: t("queueUnavailable")}
								</Text>
							) : snapshot.queue.counts.length === 0 ? (
								<Text>{t("queueEmpty")}</Text>
							) : (
								snapshot.queue.counts.map((row) => (
									<Text key={row.status} data-agentq-queue-status={row.status}>
										{t("queueCount", row.status, row.count)}
									</Text>
								))
							)}
						</Stack>
					</Card>
					<Card data-agentq-capacity>
						<Stack gap="xSmall">
							<Text>
								<strong>{t("capacityTitle")}</strong>
							</Text>
							{snapshot.capacity.length === 0 ? (
								<Text>{t("capacityEmpty")}</Text>
							) : (
								snapshot.capacity.map((row) => (
									<Text key={row.path} data-agentq-capacity-path={row.path}>
										{row.state === "unknown"
											? `${row.path}: ${t("capacityUnknown", row.reason ?? "")}`
											: `${row.path}: ${row.state}${row.headroomPct !== null ? ` (${t("capacityLeft", row.headroomPct)})` : ""}${row.reason ? ` - ${row.reason}` : ""}`}
									</Text>
								))
							)}
						</Stack>
					</Card>
					<Card data-agentq-roi>
						<Stack gap="xSmall">
							<Text>
								<strong>{t("roiTitle")}</strong>
							</Text>
							{!snapshot.roi.available ? (
								<Text>
									{snapshot.roi.error ? `${t("roiUnavailable")} ${snapshot.roi.error}` : t("roiUnavailable")}
								</Text>
							) : (
								<>
									{snapshot.roi.generatedAt ? (
										<Text>{t("roiGenerated", snapshot.roi.generatedAt)}</Text>
									) : null}
									{snapshot.roi.totalSpend !== null ? (
										<Text>{t("roiSpend", snapshot.roi.totalSpend)}</Text>
									) : null}
									<Text>{t("roiAlerts", snapshot.roi.alertCount)}</Text>
									{snapshot.roi.paths.length === 0 ? (
										<Text>{t("roiEmpty")}</Text>
									) : (
										snapshot.roi.paths.map((row) => (
											<Text key={row.id} data-agentq-roi-path={row.id}>
												{row.name}: {row.status}
												{row.roi !== null ? ` ${t("roiValue", row.roi)}` : ""}
											</Text>
										))
									)}
								</>
							)}
						</Stack>
					</Card>
					{snapshot.errors.length > 0 ? (
						<Card data-agentq-errors>
							<Stack gap="xSmall">
								<Text>
									<strong>{t("errorsTitle")}</strong>
								</Text>
								{snapshot.errors.map((error, index) => (
									<Text key={`${index}-${error}`}>{error}</Text>
								))}
							</Stack>
						</Card>
					) : null}
				</Stack>
			)}
		</Stack>
	);
}
