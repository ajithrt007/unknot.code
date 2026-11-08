import { SettingsScreen } from "./components/SettingsScreen";
import { useAppSettings } from "./settings/useAppSettings";
import { ProjectsScreen } from "./components/ProjectsScreen";
import { ProjectWorkspace } from "./components/ProjectWorkspace";
import { TabStrip } from "./components/TabStrip";
import { useWorkspace } from "./workspace/useWorkspace";
import { usePanelLayout } from "./workspace/usePanelLayout";

export default function App() {
  const workspace = useWorkspace();
  const panels = usePanelLayout();
  const preferences = useAppSettings();
  const active = workspace.tabs.find((tab) => tab.id === workspace.activeTab);
  return (
    <div className="app">
      <TabStrip
        tabs={workspace.tabs}
        active={workspace.activeTab}
        onActivate={workspace.setActiveTab}
        onClose={workspace.closeTab}
      />
      {workspace.activeTab === "projects" ? (
        <ProjectsScreen
          projects={workspace.projects}
          opening={workspace.opening}
          log={workspace.openLog}
          progress={workspace.openProgress}
          failed={workspace.openFailed}
          onOpenPath={workspace.openPath}
          onOpenRecent={workspace.openRecent}
          onDeleteProject={workspace.deleteProject}
          onDismissLog={workspace.dismissOpenLog}
        />
      ) : workspace.activeTab === "settings" ? (
        <SettingsScreen aiEnabled={preferences.settings.ai_features_enabled} loading={preferences.loading}
          saving={preferences.saving} error={preferences.error} onSetAIEnabled={preferences.setAIEnabled} />
      ) : active ? (
        <ProjectWorkspace
          key={active.id}
          aiEnabled={preferences.settings.ai_features_enabled}
          tab={active}
          layout={panels.layout}
          onTogglePanel={panels.togglePanel}
          onResizePanel={panels.resizePanel}
          onViewChange={view => workspace.setView(active.id, view)}
          onTargetChange={ref => workspace.setTarget(active.id, ref)}
          onCheckout={ref => workspace.checkoutBranch(active.id, ref)}
          onSelect={(id, intent) => workspace.select(active.id, id, intent)}
          onSave={(methodId, code) =>
            workspace.saveSource(active.id, methodId, code)
          }
          onDraft={(methodId, code) => workspace.changeDraft(active.id, methodId, code)}
          onReloadSource={(methodId) => workspace.reloadSource(active.id, methodId)}
        />
      ) : null}
    </div>
  );
}
