// The three first-run answers, turned into Brain notes. An empty answer creates nothing.
export interface FirstRunAnswers {
  style: string;
  never: string;
  purpose: string;
}

export interface FirstRunNote {
  scope: 'owner' | 'project';
  kind: 'preference' | 'policy' | 'context';
  title: string;
  content: string;
}

export function firstRunNotes(answers: FirstRunAnswers, projectName: string): FirstRunNote[] {
  const notes: FirstRunNote[] = [
    { scope: 'owner', kind: 'preference', title: 'How to answer me', content: answers.style },
    { scope: 'owner', kind: 'policy', title: 'Ask me before', content: answers.never },
    { scope: 'project', kind: 'context', title: `What ${projectName} is for`, content: answers.purpose },
  ];
  return notes.map((note) => ({ ...note, content: note.content.trim() })).filter((note) => note.content.length > 0);
}
