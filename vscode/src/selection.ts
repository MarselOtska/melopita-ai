import { realpath } from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";

export async function activeSelection(folder: vscode.WorkspaceFolder, root: string) {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.uri.scheme !== "file" ||
        vscode.workspace.getWorkspaceFolder(editor.document.uri)?.uri.toString() !== folder.uri.toString()) {
        return { error: "Select code in a file from this workspace." };
    }
    const doc = editor.document;
    const file = await realpath(doc.uri.fsPath);
    const relative = path.relative(root, file);
    if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep)) {
        return { error: "The selection points outside this workspace." };
    }
    if (editor !== vscode.window.activeTextEditor) return { error: "The active editor changed. Select the code again." };
    if (doc.isDirty) return { error: "Save the selected file before requesting an edit." };
    const selections = editor.selections.filter(s => !s.isEmpty);
    if (!selections.length) return { error: "No text is selected in the active editor." };
    if (selections.length > 128 || selections.reduce((n, s) => n + doc.offsetAt(s.end) - doc.offsetAt(s.start), 0) > 256 * 1024) {
        return { error: "The selection is too large. Select a smaller block." };
    }
    const position = (p: vscode.Position) => ({ line: p.line + 1, column: p.character + 1 });
    return { path: file, ranges: selections.map(s => ({ start: position(s.start), end: position(s.end), text: doc.getText(s) })) };
}
