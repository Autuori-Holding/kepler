// 日本語: machine-translated first pass, awaiting review by a native speaker (see ../../REVIEW.md).
// Product names stay as they are: Kepler, Kepler Agent, Captain, Capy, Convex, Slack, Asana.
import type { Area } from '..';
import type en from '../en/notices';

export default {
  'notice.agent.question': '{agent}から質問があります · {where}',
  'notice.agent.failed': '{agent}が失敗しました · {where}',
  'notice.agent.finished': '{agent}が完了しました · {where}',
  'notice.chat.finished': 'チャットが返信しました · {where}',
  'notice.chat.failed': 'チャットが失敗しました · {where}',
  'notice.outputs': { other: '{count}件の成果物ができました' },
  'notice.likedComment': '{author}が{title}へのコメントに「いいね」しました',
  'notice.likedTask': '{author}があなたのタスクに「いいね」しました',
  'notice.reacted': '{author}が{reactions}でリアクションしました · {where}',
  'notice.assigned': '{author}があなたを担当者にしました',
  'notice.on': '{author}: {title}',
  'notice.reply': '{author} · {where}で返信',
  'notice.groupMessage': '{author} · グループメッセージ',
  'notice.thread': '{author} · {where}のスレッド',
  'notice.where': '{author} · {where}',
  'notice.many': { other: '受信トレイに新着{count}件' },
  'notice.andMore': '{names}ほか',
  'notice.signIn.title': 'Keplerへの新しいサインイン',
  'notice.signIn.body': '{device}が{when}サインインしました。心当たりがない場合は、設定 › デバイスで確認してください。',
  'notice.signIn.newDevice': '新しいデバイス',
} satisfies Area<typeof en>;
