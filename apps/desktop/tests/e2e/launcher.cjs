// This entry point is never shipped. Controls stay in Electron's main process.
const { app, dialog } = require("electron");
const path = require("node:path");
const { ControlledAI, ControlledLlm, ControlledUpdater } = require("./services.cjs");
const desktop = process.env.UNKNOT_E2E_DESKTOP;
app.setPath("userData", process.env.UNKNOT_E2E_PROFILE);
app.setAppPath(desktop);
const { startApplication } = require(path.join(desktop, "dist-electron/application.js"));
const { UpdateService } = require(path.join(desktop, "dist-electron/updateService.js"));
const control = globalThis.e2e = { events: [], services: null, installed: 0, picker: null, driver: null };
dialog.showOpenDialog = async () => control.picker
  ? { canceled: false, filePaths: [control.picker] } : { canceled: true, filePaths: [] };
startApplication({
  showWindow: process.env.UNKNOT_E2E_HEADED === "1",
  ...(process.env.UNKNOT_E2E_REAL_AI ? {} : {
    createLlm: () => new ControlledLlm(),
    createAISetup: (_profile, llm) => new ControlledAI(llm),
  }),
  createUpdates: () => {
    control.driver = new ControlledUpdater();
    return new UpdateService(control.driver, {
      version: app.getVersion(), packaged: process.env.UNKNOT_E2E_UPDATES !== "disabled",
      appImage: true, portable: process.env.UNKNOT_E2E_UPDATES === "portable", token: "fixture-update-token",
    }, async () => { control.installed++; });
  },
  onReady: services => { control.services = services; },
  onEvent: (name, value) => {
    control.events.push({ name, value, time: Date.now() });
    console.log("E2E_EVENT " + JSON.stringify({ name, value }));
  },
});
