import { createClient, type SupabaseClient } from "@supabase/supabase-js";

type Workspace = {
  id: string;
  name: string;
  join_code: string;
  role: string;
};

type WorkspaceSnapshot = {
  revision: number;
  data: Record<string, unknown>;
};

type CloudBridge = {
  getData: () => Record<string, unknown>;
  emptyData: (companyName: string) => Record<string, unknown>;
  replaceData: (data: Record<string, unknown>) => void;
  toast: (message: string) => void;
};

declare global {
  interface Window {
    buildControlCloudBridge?: CloudBridge;
  }
}

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL?.trim();
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY?.trim();

const styles = document.createElement("style");
styles.textContent = `
  .cloud-local-notice,.cloud-toolbar,#cloud-gate{font-family:Inter,Arial,sans-serif}
  .cloud-local-notice{position:fixed;z-index:90;right:14px;bottom:14px;max-width:min(440px,calc(100vw - 28px));padding:10px 14px;border:1px solid #e8c66a;border-radius:9px;background:#fff8df;color:#644b08;font-size:12px;box-shadow:0 6px 24px #1720331a}
  .cloud-local-notice strong{display:block;margin-bottom:3px}
  body.cloud-auth-active{overflow:hidden}
  body.cloud-auth-active .app-shell,body.cloud-auth-active .modal-backdrop,body.cloud-auth-active .activity-backdrop,body.cloud-auth-active .day-plan-backdrop,body.cloud-auth-active .day-task-create-backdrop{display:none!important}
  #cloud-gate{position:fixed;inset:0;z-index:2000;display:grid;place-items:center;overflow:auto;padding:20px;background:linear-gradient(135deg,#101b43,#202e65 56%,#3850a8);color:#18213e}
  #cloud-gate[hidden]{display:none}
  .cloud-card{width:min(100%,460px);padding:30px;border:1px solid #ffffff50;border-radius:18px;background:#fff;box-shadow:0 24px 80px #06103366}
  .cloud-brand{display:flex;align-items:center;gap:12px;margin-bottom:24px;color:#1b2750;font-size:21px;font-weight:800}
  .cloud-brand-mark{display:grid;width:38px;height:38px;place-items:center;border-radius:12px;background:#5143ed;color:#fff;font-size:22px}
  .cloud-card h1,.cloud-card h2{margin:0 0 8px;font-size:22px;letter-spacing:-.02em}
  .cloud-card p{color:#69748c;font-size:13px;line-height:1.55}
  .cloud-card form{display:grid;gap:13px}
  .cloud-card label{display:grid;gap:6px;color:#44506b;font-size:12px;font-weight:700}
  .cloud-card input,.cloud-card select{min-width:0;height:42px;padding:0 11px;border:1px solid #d8deea;border-radius:8px;background:#fff;color:#17233f;font:inherit;font-size:14px}
  .cloud-card button{min-height:40px;padding:0 13px;border:1px solid #dce1ec;border-radius:8px;background:#fff;color:#34415f;font:inherit;font-size:13px;font-weight:700;cursor:pointer}
  .cloud-card button:disabled{opacity:.55;cursor:wait}
  .cloud-card button.cloud-primary{border-color:#5143ed;background:#5143ed;color:#fff}
  .cloud-card button.cloud-link{border:0;background:transparent;color:#5143ed}
  .cloud-card .cloud-status{min-height:20px;margin:0;color:#9a3e18;font-size:12px}
  .cloud-data-actions{display:grid;gap:9px}
  .cloud-divider{height:1px;margin:18px 0;background:#e8ebf2}
  .cloud-toolbar{position:fixed;z-index:95;right:14px;bottom:14px;display:flex;align-items:center;gap:8px;max-width:calc(100vw - 28px);padding:8px 10px;border:1px solid #dfe4ee;border-radius:10px;background:#fff;box-shadow:0 6px 24px #1720331a;color:#48546e;font-size:11px}
  .cloud-toolbar[hidden],.cloud-code-panel[hidden],.cloud-step[hidden]{display:none}
  .cloud-toolbar button{min-height:30px;padding:0 9px;border:1px solid #dce1ec;border-radius:6px;background:#fff;color:#34415f;font:inherit;font-weight:700;cursor:pointer}
  .cloud-code-panel{position:fixed;z-index:96;right:14px;bottom:60px;width:min(330px,calc(100vw - 28px));padding:13px;border:1px solid #dfe4ee;border-radius:10px;background:#fff;box-shadow:0 6px 24px #17203324;color:#48546e;font-size:12px}
  .cloud-code-panel code{display:block;overflow-wrap:anywhere;margin:8px 0;color:#18213e;font-size:13px}
  @media(max-width:600px){.cloud-card{padding:22px}.cloud-toolbar{left:10px;right:10px;justify-content:space-between;max-width:none}.cloud-code-panel{right:10px;bottom:62px}}
`;
document.head.append(styles);

function showLocalOnlyNotice(): void {
  const notice = document.createElement("div");
  notice.className = "cloud-local-notice";
  notice.setAttribute("role", "status");
  notice.innerHTML =
    "<strong>Nur lokal gespeichert</strong>Supabase ist noch nicht eingerichtet. Die Einträge bleiben in diesem Browser und werden nicht mit deinem Team synchronisiert.";
  document.body.append(notice);
}

function getCloudBridge(): CloudBridge {
  const bridge = window.buildControlCloudBridge;
  if (!bridge) throw new Error("BuildControl cloud bridge is not available.");
  return bridge;
}

if (!supabaseUrl || !supabaseAnonKey) {
  showLocalOnlyNotice();
} else {
  let bridge: CloudBridge;
  try {
    bridge = getCloudBridge();
  } catch (error) {
    showLocalOnlyNotice();
    throw error;
  }

  const supabase: SupabaseClient = createClient(supabaseUrl, supabaseAnonKey);
  let activeWorkspace: Workspace | null = null;
  let activeRevision = 0;
  let saveTimer: number | undefined;
  let isApplyingRemoteData = false;
  let isSaving = false;
  let saveQueued = false;
  let syncBlocked = false;
  let conflictBackupExported = false;
  let pendingWorkspace: Workspace | null = null;
  let pendingSnapshot: WorkspaceSnapshot | null = null;
  let pendingLocalData: Record<string, unknown> | null = null;

  document.body.classList.add("cloud-auth-active");
  const gate = document.createElement("div");
  gate.id = "cloud-gate";
  gate.innerHTML = `
    <section class="cloud-card" aria-live="polite">
      <div class="cloud-brand"><span class="cloud-brand-mark">B</span>BuildControl AI</div>
      <section id="cloud-auth-step" class="cloud-step">
        <h1 id="cloud-auth-title">Bei deinem Team anmelden</h1>
        <p id="cloud-auth-description">Melde dich an, um die Daten deines Betriebs sicher zu synchronisieren.</p>
        <form id="cloud-auth-form">
          <label>E-Mail-Adresse<input name="email" type="email" autocomplete="email" required maxlength="254"></label>
          <label>Passwort<input name="password" type="password" autocomplete="current-password" required minlength="8" maxlength="128"></label>
          <button class="cloud-primary" id="cloud-auth-submit" type="submit">Anmelden</button>
          <button class="cloud-link" id="cloud-auth-toggle" type="button">Noch kein Konto? Konto erstellen</button>
          <p class="cloud-status" id="cloud-auth-status" role="status"></p>
        </form>
      </section>
      <section id="cloud-workspace-step" class="cloud-step" hidden>
        <h2>Deinen Betrieb verbinden</h2>
        <p>Erstelle einen neuen Team-Bereich oder tritt mit einem Beitrittscode einem bestehenden bei. Lokale Daten werden nicht automatisch hochgeladen.</p>
        <form id="cloud-create-workspace-form">
          <label>Name des Betriebs<input name="name" type="text" required minlength="1" maxlength="100" autocomplete="organization"></label>
          <button class="cloud-primary" type="submit">Neuen Team-Bereich erstellen</button>
        </form>
        <div class="cloud-divider"></div>
        <form id="cloud-join-workspace-form">
          <label>Team-Beitrittscode<input name="joinCode" type="text" required minlength="16" maxlength="64" autocomplete="off"></label>
          <button type="submit">Mit vorhandenem Team verbinden</button>
        </form>
        <p class="cloud-status" id="cloud-workspace-status" role="status"></p>
        <button class="cloud-link" type="button" data-cloud-action="sign-out">Abmelden</button>
      </section>
      <section id="cloud-select-step" class="cloud-step" hidden>
        <h2>Team auswählen</h2>
        <p>Dein Konto gehört zu mehreren Team-Bereichen.</p>
        <form id="cloud-select-workspace-form">
          <label>Team<select name="workspace" required></select></label>
          <button class="cloud-primary" type="submit">Team öffnen</button>
        </form>
        <p class="cloud-status" id="cloud-select-status" role="status"></p>
        <button class="cloud-link" type="button" data-cloud-action="sign-out">Abmelden</button>
      </section>
      <section id="cloud-data-step" class="cloud-step" hidden>
        <h2 id="cloud-data-title">Lokale Daten prüfen</h2>
        <p id="cloud-data-description"></p>
        <div class="cloud-data-actions">
          <button class="cloud-primary" type="button" data-cloud-action="import-local">Lokale Daten ins leere Team kopieren</button>
          <button type="button" data-cloud-action="use-remote">Lokale Sicherung herunterladen und Teamdaten laden</button>
          <button type="button" data-cloud-action="start-empty">Leeres Team starten und lokale Daten sichern</button>
        </div>
        <p class="cloud-status" id="cloud-data-status" role="status"></p>
        <button class="cloud-link" type="button" data-cloud-action="sign-out">Abmelden</button>
      </section>
    </section>
  `;
  document.body.append(gate);

  const toolbar = document.createElement("div");
  toolbar.className = "cloud-toolbar";
  toolbar.hidden = true;
  toolbar.innerHTML = `
    <span id="cloud-sync-status" role="status">Verbinde …</span>
    <button type="button" data-cloud-action="team-code">Teamcode</button>
    <button type="button" data-cloud-action="retry-sync" hidden>Erneut versuchen</button>
    <button type="button" data-cloud-action="export-local" hidden>Lokale Daten sichern</button>
    <button type="button" data-cloud-action="reload-data" hidden>Neu laden</button>
    <button type="button" data-cloud-action="sign-out">Abmelden</button>
  `;
  document.body.append(toolbar);

  const codePanel = document.createElement("div");
  codePanel.className = "cloud-code-panel";
  codePanel.hidden = true;
  codePanel.innerHTML = `
    <strong>Team-Beitrittscode</strong>
    <p>Teile diesen Code nur mit Personen, die zu deinem Betrieb gehören.</p>
    <code id="cloud-team-code"></code>
    <button type="button" data-cloud-action="copy-team-code">Code kopieren</button>
  `;
  document.body.append(codePanel);

  const authStep = gate.querySelector<HTMLElement>("#cloud-auth-step")!;
  const workspaceStep = gate.querySelector<HTMLElement>("#cloud-workspace-step")!;
  const selectStep = gate.querySelector<HTMLElement>("#cloud-select-step")!;
  const dataStep = gate.querySelector<HTMLElement>("#cloud-data-step")!;
  const authForm = gate.querySelector<HTMLFormElement>("#cloud-auth-form")!;
  const authStatus = gate.querySelector<HTMLElement>("#cloud-auth-status")!;
  const workspaceStatus = gate.querySelector<HTMLElement>("#cloud-workspace-status")!;
  const selectStatus = gate.querySelector<HTMLElement>("#cloud-select-status")!;
  const dataStatus = gate.querySelector<HTMLElement>("#cloud-data-status")!;
  const syncStatus = toolbar.querySelector<HTMLElement>("#cloud-sync-status")!;
  const retryButton = toolbar.querySelector<HTMLButtonElement>('[data-cloud-action="retry-sync"]')!;
  const reloadButton = toolbar.querySelector<HTMLButtonElement>('[data-cloud-action="reload-data"]')!;
  const exportButton = toolbar.querySelector<HTMLButtonElement>('[data-cloud-action="export-local"]')!;
  const codeValue = codePanel.querySelector<HTMLElement>("#cloud-team-code")!;
  const setStatus = (node: HTMLElement, message: string): void => {
    node.textContent = message;
  };
  const setStep = (step: "auth" | "workspace" | "select" | "data"): void => {
    authStep.hidden = step !== "auth";
    workspaceStep.hidden = step !== "workspace";
    selectStep.hidden = step !== "select";
    dataStep.hidden = step !== "data";
  };
  const setAuthMode = (mode: "login" | "signup"): void => {
    const title = gate.querySelector<HTMLElement>("#cloud-auth-title")!;
    const description = gate.querySelector<HTMLElement>("#cloud-auth-description")!;
    const submit = gate.querySelector<HTMLButtonElement>("#cloud-auth-submit")!;
    const toggle = gate.querySelector<HTMLButtonElement>("#cloud-auth-toggle")!;
    const password = authForm.elements.namedItem("password") as HTMLInputElement;
    password.autocomplete = mode === "signup" ? "new-password" : "current-password";
    title.textContent = mode === "signup" ? "Konto erstellen" : "Bei deinem Team anmelden";
    description.textContent =
      mode === "signup"
        ? "Erstelle dein persönliches Konto. Danach kannst du einen Team-Bereich anlegen oder einem bestehenden beitreten."
        : "Melde dich an, um die Daten deines Betriebs sicher zu synchronisieren.";
    submit.textContent = mode === "signup" ? "Konto erstellen" : "Anmelden";
    toggle.textContent =
      mode === "signup" ? "Zurück zur Anmeldung" : "Noch kein Konto? Konto erstellen";
    authForm.dataset.mode = mode;
    setStatus(authStatus, "");
  };

  async function fetchWorkspaces(): Promise<Workspace[]> {
    const { data: memberships, error: membershipError } = await supabase
      .from("buildcontrol_workspace_members")
      .select("workspace_id, role");
    if (membershipError) throw membershipError;
    const membershipRows = memberships ?? [];
    if (!membershipRows.length) return [];

    const workspaceIds = membershipRows.map((membership) => membership.workspace_id);
    const { data: workspaces, error: workspaceError } = await supabase
      .from("buildcontrol_workspaces")
      .select("id, name, join_code")
      .in("id", workspaceIds)
      .order("name");
    if (workspaceError) throw workspaceError;

    return (workspaces ?? []).map((workspace) => ({
      ...workspace,
      role: membershipRows.find((member) => member.workspace_id === workspace.id)?.role ?? "member",
    }));
  }

  const syncStateKey = "buildcontrol-cloud-sync-state";
  async function dataHash(data: Record<string, unknown>): Promise<string> {
    const bytes = new TextEncoder().encode(JSON.stringify(data));
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  }

  function hasLocalRecords(data: Record<string, unknown>): boolean {
    if (data.isDemoData === true) return false;
    if (typeof data.companyName === "string" && data.companyName.trim()) return true;
    return hasBusinessData(data);
  }

  function hasBusinessData(data: Record<string, unknown>): boolean {
    if (data.isDemoData === true) return false;
    return Object.values(data).some(
      (value) =>
        Array.isArray(value)
          ? value.some(
              (item) =>
                !item ||
                typeof item !== "object" ||
                !("starterExample" in item) ||
                item.starterExample !== true,
            )
          : value !== null &&
            typeof value === "object" &&
            Object.keys(value).length > 0,
    );
  }

  function downloadLocalBackup(workspaceName: string, data: Record<string, unknown>): void {
    const backup = {
      workspaceName,
      exportedAt: new Date().toISOString(),
      data,
    };
    const blob = new Blob([JSON.stringify(backup, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `buildcontrol-${workspaceName.replace(/[^a-z0-9-]/gi, "-")}-backup.json`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function activateWorkspace(
    workspace: Workspace,
    snapshot: WorkspaceSnapshot,
    data: Record<string, unknown>,
    shouldSave: boolean,
  ): Promise<void> {
    activeWorkspace = workspace;
    activeRevision = Number(snapshot.revision);
    syncBlocked = false;
    conflictBackupExported = false;
    saveQueued = false;

    isApplyingRemoteData = true;
    try {
      bridge.replaceData(data);
    } finally {
      isApplyingRemoteData = false;
    }

    document.body.classList.remove("cloud-auth-active");
    gate.hidden = true;
    toolbar.hidden = false;
    codeValue.textContent = workspace.join_code;
    setStatus(
      syncStatus,
      workspace.role === "owner"
        ? `Verbunden · ${workspace.name} · Eigentümer`
        : `Verbunden · ${workspace.name} · Mitarbeitendenansicht`,
    );

    if (shouldSave) await saveWorkspaceSnapshot();
    else {
      try {
        localStorage.setItem(
          syncStateKey,
          JSON.stringify({
            workspaceId: workspace.id,
            revision: activeRevision,
            dataHash: await dataHash(bridge.getData()),
          }),
        );
      } catch {
        setStatus(syncStatus, "Verbunden · lokaler Cache-Marker nicht gespeichert");
      }
    }
  }

  async function loadWorkspace(workspace: Workspace): Promise<void> {
    setStatus(syncStatus, `Lade ${workspace.name} …`);
    const { data: snapshot, error } = await supabase
      .from("buildcontrol_workspace_snapshots")
      .select("revision, data")
      .eq("workspace_id", workspace.id)
      .single();
    if (error) throw error;

    const remoteData = snapshot.data as Record<string, unknown>;
    const localData = bridge.getData();
    const localHasRecords = hasLocalRecords(localData);
    if (localHasRecords) {
      let savedSyncState: { workspaceId?: string; revision?: number; dataHash?: string } | null = null;
      try {
        savedSyncState = JSON.parse(localStorage.getItem(syncStateKey) ?? "null");
      } catch {
        savedSyncState = null;
      }
      const localHash = await dataHash(localData);
      const cacheMatches =
        savedSyncState?.workspaceId === workspace.id &&
        Number(savedSyncState.revision) === Number(snapshot.revision) &&
        savedSyncState.dataHash === localHash;
      if (!cacheMatches) {
        pendingWorkspace = workspace;
        pendingSnapshot = {
          revision: Number(snapshot.revision),
          data: remoteData,
        };
        pendingLocalData = localData;
        const remoteIsEmpty = !hasBusinessData(remoteData);
        gate.querySelector<HTMLElement>("#cloud-data-title")!.textContent = remoteIsEmpty
          ? "Lokale Firmendaten gefunden"
          : "Lokale Daten von Teamdaten unterscheiden sich";
        gate.querySelector<HTMLElement>("#cloud-data-description")!.textContent = remoteIsEmpty
          ? "Der Team-Bereich ist noch leer. Du kannst deine bisherigen lokalen App-Daten auf ausdrücklichen Wunsch einmalig ins Team kopieren oder zuerst eine Sicherung herunterladen und leer starten."
          : "Auf diesem Gerät liegen lokale App-Daten, die nicht als synchronisiert markiert sind. Lade sie vor dem Wechsel als Sicherung herunter; lokale Daten werden nicht über Teamdaten geschrieben.";
        gate.querySelector<HTMLButtonElement>('[data-cloud-action="import-local"]')!.hidden =
          !remoteIsEmpty;
        gate.querySelector<HTMLButtonElement>('[data-cloud-action="start-empty"]')!.hidden =
          !remoteIsEmpty;
        gate.querySelector<HTMLButtonElement>('[data-cloud-action="use-remote"]')!.hidden =
          remoteIsEmpty;
        setStatus(dataStatus, "");
        setStep("data");
        gate.hidden = false;
        return;
      }
    }

    const remoteIsEmpty = !hasBusinessData(remoteData);
    const data = remoteIsEmpty ? bridge.emptyData(workspace.name) : remoteData;
    await activateWorkspace(workspace, snapshot, data, remoteIsEmpty);
  }

  async function loadWorkspaceChoices(): Promise<void> {
    setStatus(authStatus, "Lade deine Team-Bereiche …");
    try {
      const workspaces = await fetchWorkspaces();
      if (!workspaces.length) {
        setStep("workspace");
        setStatus(workspaceStatus, "");
        return;
      }
      if (workspaces.length === 1) {
        await loadWorkspace(workspaces[0]);
        return;
      }

      const select = gate.querySelector<HTMLSelectElement>(
        "#cloud-select-workspace-form select",
      )!;
      select.replaceChildren(
        ...workspaces.map((workspace) => {
          const option = document.createElement("option");
          option.value = workspace.id;
          option.textContent = `${workspace.name} · ${workspace.role}`;
          return option;
        }),
      );
      select.dataset.workspaces = JSON.stringify(workspaces);
      setStep("select");
      setStatus(selectStatus, "");
    } catch (error) {
      setStep("auth");
      setStatus(authStatus, errorMessage(error));
    }
  }

  async function saveWorkspaceSnapshot(): Promise<void> {
    if (!activeWorkspace || isApplyingRemoteData || syncBlocked) return;
    if (activeWorkspace.role !== "owner") {
      setStatus(syncStatus, "Schreibgeschützt · Mitarbeitendenrolle");
      retryButton.hidden = true;
      return;
    }
    const currentData = bridge.getData();
    if (currentData.isDemoData === true) {
      setStatus(syncStatus, "Demo-Daten werden nicht synchronisiert");
      return;
    }

    if (isSaving) {
      saveQueued = true;
      return;
    }

    isSaving = true;
    setStatus(syncStatus, "Synchronisiere …");
    try {
      const { data, error } = await supabase.rpc("buildcontrol_save_workspace_snapshot", {
        p_workspace_id: activeWorkspace.id,
        p_expected_revision: activeRevision,
        p_data: currentData,
      });
      if (error) {
        if (error.code === "40001") {
          syncBlocked = true;
          setStatus(syncStatus, "Teamdaten haben sich geändert");
          exportButton.hidden = false;
          reloadButton.hidden = false;
          reloadButton.disabled = true;
          bridge.toast("Ein anderes Gerät hat Teamdaten gespeichert. Lade zuerst die aktuelle Version.");
        } else {
          setStatus(syncStatus, "Synchronisierung fehlgeschlagen");
          retryButton.hidden = false;
          bridge.toast(`Cloud-Synchronisierung fehlgeschlagen: ${error.message}`);
        }
        return;
      }
      activeRevision = Number(data);
      let cacheMarkerSaved = true;
      try {
        localStorage.setItem(
          syncStateKey,
          JSON.stringify({
            workspaceId: activeWorkspace.id,
            revision: activeRevision,
            dataHash: await dataHash(bridge.getData()),
          }),
        );
      } catch {
        cacheMarkerSaved = false;
      }
      retryButton.hidden = true;
      exportButton.hidden = true;
      reloadButton.hidden = true;
      conflictBackupExported = false;
      setStatus(
        syncStatus,
        cacheMarkerSaved
          ? `Synchronisiert · ${new Date().toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" })}`
          : "Gespeichert · lokaler Cache-Marker nicht aktualisiert",
      );
    } catch (error) {
      setStatus(syncStatus, "Synchronisierung fehlgeschlagen");
      retryButton.hidden = false;
      bridge.toast(`Cloud-Synchronisierung fehlgeschlagen: ${errorMessage(error)}`);
    } finally {
      isSaving = false;
      if (saveQueued && !syncBlocked) {
        saveQueued = false;
        await saveWorkspaceSnapshot();
      }
    }
  }

  async function reloadWorkspaceData(): Promise<void> {
    if (!activeWorkspace) return;
    if (syncBlocked && !conflictBackupExported) {
      bridge.toast("Sichere zuerst deine lokalen Änderungen, bevor du die Teamversion lädst.");
      return;
    }
    try {
      const { data: snapshot, error } = await supabase
        .from("buildcontrol_workspace_snapshots")
        .select("revision, data")
        .eq("workspace_id", activeWorkspace.id)
        .single();
      if (error) throw error;
      activeRevision = Number(snapshot.revision);
      syncBlocked = false;
      isApplyingRemoteData = true;
      try {
        bridge.replaceData(snapshot.data as Record<string, unknown>);
      } finally {
        isApplyingRemoteData = false;
      }
      try {
        localStorage.setItem(
          syncStateKey,
          JSON.stringify({
            workspaceId: activeWorkspace.id,
            revision: activeRevision,
            dataHash: await dataHash(bridge.getData()),
          }),
        );
      } catch {
        setStatus(syncStatus, "Teamdaten geladen · lokaler Cache-Marker nicht aktualisiert");
      }
      exportButton.hidden = true;
      reloadButton.hidden = true;
      reloadButton.disabled = false;
      conflictBackupExported = false;
      if (!syncStatus.textContent?.startsWith("Teamdaten geladen")) {
        setStatus(syncStatus, `Synchronisiert · ${new Date().toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" })}`);
      }
    } catch (error) {
      bridge.toast(`Teamdaten konnten nicht neu geladen werden: ${errorMessage(error)}`);
    }
  }

  async function signOut(): Promise<void> {
    const { error } = await supabase.auth.signOut();
    if (error) {
      bridge.toast(`Abmelden fehlgeschlagen: ${error.message}`);
      return;
    }
    activeWorkspace = null;
    syncBlocked = false;
    conflictBackupExported = false;
    toolbar.hidden = true;
    codePanel.hidden = true;
    gate.hidden = false;
    document.body.classList.add("cloud-auth-active");
    setStep("auth");
    setAuthMode("login");
    authForm.reset();
    setStatus(authStatus, "Du wurdest abgemeldet.");
  }

  function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : "Unbekannter Fehler";
  }

  gate.addEventListener("click", (event) => {
    const target = (event.target as HTMLElement).closest<HTMLButtonElement>(
      '[data-cloud-action="sign-out"]',
    );
    if (target) void signOut();
  });

  gate.addEventListener("click", async (event) => {
    const target = (event.target as HTMLElement).closest<HTMLButtonElement>(
      '[data-cloud-action="import-local"],[data-cloud-action="start-empty"],[data-cloud-action="use-remote"]',
    );
    if (!target || !pendingWorkspace || !pendingSnapshot || !pendingLocalData) return;

    const action = target.dataset.cloudAction;
    target.disabled = true;
    try {
      let data: Record<string, unknown>;
      let shouldSave = false;
      if (action === "import-local") {
        data = pendingLocalData;
        shouldSave = true;
      } else if (action === "start-empty") {
        downloadLocalBackup(pendingWorkspace.name, pendingLocalData);
        data = bridge.emptyData(pendingWorkspace.name);
        shouldSave = true;
      } else {
        downloadLocalBackup(pendingWorkspace.name, pendingLocalData);
        data = pendingSnapshot.data;
      }

      const workspace = pendingWorkspace;
      const snapshot = pendingSnapshot;
      pendingWorkspace = null;
      pendingSnapshot = null;
      pendingLocalData = null;
      await activateWorkspace(workspace, snapshot, data, shouldSave);
    } catch (error) {
      setStatus(dataStatus, errorMessage(error));
    } finally {
      target.disabled = false;
    }
  });

  gate.querySelector<HTMLButtonElement>("#cloud-auth-toggle")!.addEventListener("click", () => {
    setAuthMode(authForm.dataset.mode === "signup" ? "login" : "signup");
  });

  authForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const submit = authForm.querySelector<HTMLButtonElement>('[type="submit"]')!;
    submit.disabled = true;
    setStatus(authStatus, "Bitte warten …");
    const formData = new FormData(authForm);
    const email = String(formData.get("email") ?? "").trim().toLowerCase();
    const password = String(formData.get("password") ?? "");
    try {
      if (authForm.dataset.mode === "signup") {
        const { data, error } = await supabase.auth.signUp({ email, password });
        if (error) throw error;
        if (!data.session) {
          setStatus(authStatus, "Konto erstellt. Bestätige deine E-Mail und melde dich danach hier an.");
        } else {
          await loadWorkspaceChoices();
        }
      } else {
        const { data, error } = await supabase.auth.signInWithPassword({ email, password });
        if (error) throw error;
        if (!data.session) throw new Error("Anmeldung fehlgeschlagen. Bitte erneut versuchen.");
        await loadWorkspaceChoices();
      }
    } catch (error) {
      setStatus(authStatus, errorMessage(error));
    } finally {
      submit.disabled = false;
    }
  });

  gate.querySelector<HTMLFormElement>("#cloud-create-workspace-form")!.addEventListener(
    "submit",
    async (event) => {
      event.preventDefault();
      const form = event.currentTarget as HTMLFormElement;
      const submit = form.querySelector<HTMLButtonElement>('[type="submit"]')!;
      submit.disabled = true;
      try {
        const name = String(new FormData(form).get("name") ?? "").trim();
        const { error } = await supabase.rpc("buildcontrol_create_workspace", {
          p_name: name,
        });
        if (error) throw error;
        await loadWorkspaceChoices();
      } catch (error) {
        setStatus(workspaceStatus, errorMessage(error));
      } finally {
        submit.disabled = false;
      }
    },
  );

  gate.querySelector<HTMLFormElement>("#cloud-join-workspace-form")!.addEventListener(
    "submit",
    async (event) => {
      event.preventDefault();
      const form = event.currentTarget as HTMLFormElement;
      const submit = form.querySelector<HTMLButtonElement>('[type="submit"]')!;
      submit.disabled = true;
      try {
        const joinCode = String(new FormData(form).get("joinCode") ?? "").trim();
        const { error } = await supabase.rpc("buildcontrol_join_workspace", {
          p_join_code: joinCode,
        });
        if (error) throw error;
        await loadWorkspaceChoices();
      } catch (error) {
        setStatus(workspaceStatus, errorMessage(error));
      } finally {
        submit.disabled = false;
      }
    },
  );

  gate.querySelector<HTMLFormElement>("#cloud-select-workspace-form")!.addEventListener(
    "submit",
    async (event) => {
      event.preventDefault();
      const form = event.currentTarget as HTMLFormElement;
      const select = form.elements.namedItem("workspace") as HTMLSelectElement;
      const workspaces = JSON.parse(select.dataset.workspaces ?? "[]") as Workspace[];
      const workspace = workspaces.find((item) => item.id === select.value);
      if (!workspace) {
        setStatus(selectStatus, "Der ausgewählte Team-Bereich wurde nicht gefunden.");
        return;
      }
      const submit = form.querySelector<HTMLButtonElement>('[type="submit"]')!;
      submit.disabled = true;
      try {
        await loadWorkspace(workspace);
      } catch (error) {
        setStatus(selectStatus, errorMessage(error));
      } finally {
        submit.disabled = false;
      }
    },
  );

  toolbar.addEventListener("click", async (event) => {
    const target = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-cloud-action]");
    if (!target) return;
    if (target.dataset.cloudAction === "sign-out") await signOut();
    if (target.dataset.cloudAction === "reload-data") await reloadWorkspaceData();
    if (target.dataset.cloudAction === "retry-sync") {
      retryButton.hidden = true;
      await saveWorkspaceSnapshot();
    }
    if (target.dataset.cloudAction === "export-local" && activeWorkspace) {
      const backup = {
        workspaceId: activeWorkspace.id,
        workspaceName: activeWorkspace.name,
        revision: activeRevision,
        exportedAt: new Date().toISOString(),
        data: bridge.getData(),
      };
      const blob = new Blob([JSON.stringify(backup, null, 2)], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `buildcontrol-${activeWorkspace.name.replace(/[^a-z0-9-]/gi, "-")}-backup.json`;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      conflictBackupExported = true;
      reloadButton.disabled = false;
      setStatus(syncStatus, "Lokale Änderungen gesichert · Teamversion kann geladen werden");
    }
    if (target.dataset.cloudAction === "team-code") codePanel.hidden = !codePanel.hidden;
  });

  codePanel.addEventListener("click", async (event) => {
    const target = (event.target as HTMLElement).closest<HTMLButtonElement>(
      '[data-cloud-action="copy-team-code"]',
    );
    if (!target) return;
    try {
      await navigator.clipboard.writeText(codeValue.textContent ?? "");
      bridge.toast("Team-Beitrittscode kopiert.");
    } catch {
      bridge.toast(`Team-Beitrittscode: ${codeValue.textContent ?? ""}`);
    }
  });

  window.addEventListener("buildcontrol:data-saved", () => {
    if (!activeWorkspace || isApplyingRemoteData || syncBlocked) return;
    if (saveTimer !== undefined) window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => {
      saveTimer = undefined;
      void saveWorkspaceSnapshot();
    }, 500);
  });

  window.addEventListener("online", () => {
    if (activeWorkspace && !syncBlocked) void saveWorkspaceSnapshot();
  });

  setAuthMode("login");
  void supabase.auth.getSession().then(({ data, error }) => {
    if (error) {
      setStatus(authStatus, error.message);
      return;
    }
    if (data.session) void loadWorkspaceChoices();
  });
}
