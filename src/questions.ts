/**
 * The questions of this window that wait for an answer.
 *
 * They are asked in messages that do not block the window, and VS Code takes such a message off the
 * screen after a few seconds: from then on it is only under the bell. So a question that is open is
 * also kept here, and while there is one the status bar says so (`questionsSign`). A click there
 * asks again.
 */
import * as vscode from 'vscode';

export interface OpenQuestion {
  /** what it is about, in a few words: its row in the list when several are open */
  label: string;
  /** shows the question again */
  ask: () => void;
}

/** the kinds of question, in the order they are listed: the ones about the settings first, because the one about the scripts waits for them */
export type QuestionId = 'held' | 'server' | 'scripts';
const ORDER: QuestionId[] = ['held', 'server', 'scripts'];

export class OpenQuestions implements vscode.Disposable {
  private readonly open = new Map<QuestionId, OpenQuestion>();
  private readonly changed = new vscode.EventEmitter<void>();
  /** a question was opened, or one was answered or does not apply any more */
  readonly onDidChange = this.changed.event;

  get all(): OpenQuestion[] {
    return ORDER.map(id => this.open.get(id)).filter((q): q is OpenQuestion => !!q);
  }

  /** Whether the question of this kind is open. */
  has(id: QuestionId): boolean {
    return this.open.has(id);
  }

  /** Opens the question of one kind (`id`), or closes it (`undefined`). Opening it again replaces what is asked. */
  set(id: QuestionId, question: OpenQuestion | undefined): void {
    if (!question && !this.open.has(id)) {
      return;
    }
    if (question) {
      this.open.set(id, question);
    } else {
      this.open.delete(id);
    }
    this.changed.fire();
  }

  /** Asks the open question again. When several are open, the user picks one from a short list. */
  async show(): Promise<void> {
    const all = this.all;
    if (!all.length) {
      vscode.window.setStatusBarMessage('SSH Config Manager: no question is waiting for an answer in this window.', 4000);
      return;
    }
    if (all.length === 1) {
      all[0].ask();
      return;
    }
    const pick = await vscode.window.showQuickPick(all.map(q => ({ label: q.label, q })), { placeHolder: 'Which question do you want to see again?' });
    // it may have been answered while the list was open
    if (pick && this.all.includes(pick.q)) {
      pick.q.ask();
    }
  }

  dispose(): void {
    this.open.clear();
    this.changed.dispose();
  }
}

/** the command behind the sign: `OpenQuestions.show` */
export const QUESTIONS_COMMAND = 'sshManager.openQuestions';

/**
 * The sign in the status bar: there while a question is open in this window, gone when all are answered
 * or do not apply any more. It has an id of its own, so VS Code remembers when the user hid it.
 */
export function questionsSign(questions: OpenQuestions): vscode.Disposable {
  const item = vscode.window.createStatusBarItem('sshManager.questions', vscode.StatusBarAlignment.Left, 9999);
  item.name = 'SSH Config Manager: Open Questions';
  item.text = '$(question) SCM: needs an answer';
  item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
  item.command = QUESTIONS_COMMAND;
  const draw = () => {
    const all = questions.all;
    if (!all.length) {
      item.hide();
      return;
    }
    // "has", not "asked": the sign is also there for a question whose message this window has not shown (it was in the
    // background when the question came up), or shows only once by itself (a window that is held a second time)
    item.tooltip = all.length === 1
      ? 'SSH Config Manager has a question in this window that has no answer yet. Click to see it.'
      : `SSH Config Manager has ${all.length} questions in this window that have no answer yet. Click to choose one and see it.`;
    item.show();
  };
  const sub = questions.onDidChange(draw);
  draw();
  return {
    dispose: () => {
      sub.dispose();
      item.dispose();
    },
  };
}
