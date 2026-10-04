// Drafts outlive editor mounts and background index revisions.
export class EditorDrafts {
  private drafts = new Map<string, { methodId: string; code: string }>();

  get(projectId: string, methodId: string | null): string | undefined {
    const draft = this.drafts.get(projectId);
    return draft?.methodId === methodId ? draft.code : undefined;
  }

  set(projectId: string, methodId: string, code: string, original: string, saving = false): void {
    if (code === original && !saving) this.clear(projectId);
    else this.drafts.set(projectId, { methodId, code });
  }

  saved(projectId: string, methodId: string, code: string): void {
    // A previous save must not erase edits made while that save was in flight.
    if (this.get(projectId, methodId) === code) this.clear(projectId);
  }

  clear(projectId: string): void {
    this.drafts.delete(projectId);
  }
}
