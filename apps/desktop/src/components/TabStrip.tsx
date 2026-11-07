import projectsIconUrl from "../assets/projects-icon.png";
import { ToolbarIcon } from "./ToolbarIcon";

interface Tab {
  id: string;
  title: string;
}
export function TabStrip({
  tabs,
  active,
  onActivate,
  onClose,
}: {
  tabs: Tab[];
  active: string;
  onActivate: (id: string) => void;
  onClose: (id: string) => void;
}) {
  return (
    <nav className="tab-strip" aria-label="Open tabs">
      <div className="tab-strip__fixed">
        <div className={`editor-tab editor-tab--fixed ${active === "projects" ? "editor-tab--active" : ""}`}>
          <button className="editor-tab__label" aria-label="Projects" title="Projects"
            aria-pressed={active === "projects"} onClick={() => onActivate("projects")}>
            <svg className="projects-tab-icon" viewBox={active === "projects" ? "213 25 145 136" : "30 24 145 140"}
              aria-hidden="true" focusable="false">
              <image href={projectsIconUrl} width="380" height="192" />
            </svg>
          </button>
        </div>
        <div className={`editor-tab editor-tab--fixed ${active === "settings" ? "editor-tab--active" : ""}`}>
          <button className="editor-tab__label" aria-label="Settings" title="Settings"
            aria-pressed={active === "settings"} onClick={() => onActivate("settings")}>
            <ToolbarIcon name="settings" />
          </button>
        </div>
      </div>
      <div className="tab-strip__projects">
        {tabs.map((tab) => (
          <div
            key={tab.id}
            className={`editor-tab ${active === tab.id ? "editor-tab--active" : ""}`}
          >
            <button
              className="editor-tab__label"
              onClick={() => onActivate(tab.id)}
            >
              {tab.title}
            </button>
            <button
              className="editor-tab__close"
              aria-label={`Close ${tab.title}`}
              title={`Close ${tab.title}`}
              onClick={() => onClose(tab.id)}
            >
              ×
            </button>
          </div>
        ))}
      </div>
    </nav>
  );
}
