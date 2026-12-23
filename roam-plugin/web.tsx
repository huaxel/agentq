import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { appView, MonitoringIcon } from "@earendil-works/pi-roam/v1/web";
import { AgentQScreen } from "./agentq-app.tsx";
import { AgentQApp } from "./contract.ts";
import { messages } from "./messages.ts";

export default defineFacet((_host, self) => {
	appView(self, {
		id: AgentQApp,
		title: messages.message("appTitle"),
		icon: MonitoringIcon,
		component: AgentQScreen,
	});
	self.contribute(Translations, messages.translations);
});
