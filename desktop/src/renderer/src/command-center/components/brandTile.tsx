// Identity tile for a plugin, an MCP server or a workspace integration. The glyph names the
// category (or the publisher when the catalog knows it); it is never a drawn brand logo.
import type { ReactElement } from 'react';
import {
  BookOpen,
  Cloud,
  Code2,
  CreditCard,
  Database,
  FileCode2,
  Flame,
  FlaskConical,
  GitBranch,
  Globe2,
  HeartPulse,
  Layers,
  Network,
  Palette,
  PenTool,
  Plug,
  Puzzle,
  Server,
  ShieldCheck,
  Sparkles,
  Workflow,
  Wrench,
} from 'lucide-react';

export interface BrandTile {
  icon: ReactElement;
  bg: string;
  fg: string;
}

export function brandTile(iconKey: string): BrandTile {
  const k = iconKey.toLowerCase();
  if (k.includes('swarm')) {
    return { icon: <Network size={18} aria-hidden="true" />, bg: '#152538', fg: '#60a5fa' };
  }
  if (k.includes('aaa-ui') || k.includes('mobbin') || k.includes('design')) {
    return { icon: <Palette size={18} aria-hidden="true" />, bg: '#211834', fg: '#c084fc' };
  }
  if (k.includes('chrome')) {
    return { icon: <Globe2 size={18} aria-hidden="true" />, bg: '#10262b', fg: '#2dd4bf' };
  }
  if (k.includes('cloudflare')) {
    return { icon: <Cloud size={18} aria-hidden="true" />, bg: '#2b1b0e', fg: '#fb923c' };
  }
  if (k.includes('figma')) {
    return { icon: <PenTool size={18} aria-hidden="true" />, bg: '#261428', fg: '#f472b6' };
  }
  if (k.includes('firebase')) {
    return { icon: <Flame size={18} aria-hidden="true" />, bg: '#2b1e0c', fg: '#fbbf24' };
  }
  if (k.includes('stripe')) {
    return { icon: <CreditCard size={18} aria-hidden="true" />, bg: '#211f45', fg: '#818cf8' };
  }
  if (k.includes('health')) {
    return { icon: <HeartPulse size={18} aria-hidden="true" />, bg: '#29141a', fg: '#fb7185' };
  }
  if (k.includes('n8n') || k.includes('workflow')) {
    return { icon: <Workflow size={18} aria-hidden="true" />, bg: '#2b151e', fg: '#f43f5e' };
  }
  if (k.includes('claude') || k.includes('anthropic')) {
    return { icon: <Sparkles size={18} aria-hidden="true" />, bg: '#2b1d14', fg: '#f59e0b' };
  }
  if (k.includes('openai') || k.includes('codex')) {
    return { icon: <Layers size={18} aria-hidden="true" />, bg: '#112520', fg: '#34d399' };
  }
  if (k.includes('knowledge') || k.includes('docs') || k.includes('skill')) {
    return { icon: <BookOpen size={18} aria-hidden="true" />, bg: '#132234', fg: '#38bdf8' };
  }
  if (k.includes('github') || k.includes('git')) {
    return { icon: <GitBranch size={18} aria-hidden="true" />, bg: '#11131a', fg: '#eceef2' };
  }
  if (k.includes('gemini') || k.includes('ai') || k.includes('elephant')) {
    return { icon: <Sparkles size={18} aria-hidden="true" />, bg: '#16243b', fg: '#60a5fa' };
  }
  if (k.includes('security') || k.includes('owasp') || k.includes('eros')) {
    return { icon: <ShieldCheck size={18} aria-hidden="true" />, bg: '#261b0e', fg: '#fbbf24' };
  }
  if (k.includes('test') || k.includes('vitest') || k.includes('playwright')) {
    return { icon: <FlaskConical size={18} aria-hidden="true" />, bg: '#11251f', fg: '#34d399' };
  }
  if (k.includes('sql') || k.includes('database') || k.includes('postgres') || k.includes('supabase')) {
    return { icon: <Database size={18} aria-hidden="true" />, bg: '#162138', fg: '#60a5fa' };
  }
  if (k.includes('typescript') || k.includes('language') || k.includes('rust') || k.includes('web')) {
    return { icon: <Code2 size={18} aria-hidden="true" />, bg: '#142533', fg: '#38bdf8' };
  }
  if (k.includes('docker') || k.includes('devops') || k.includes('aws') || k.includes('cloud')) {
    return { icon: <Server size={18} aria-hidden="true" />, bg: '#2b180e', fg: '#fb923c' };
  }
  if (k.includes('mcp')) {
    return { icon: <Plug size={18} aria-hidden="true" />, bg: '#1e1933', fg: '#a78bfa' };
  }
  if (k.includes('lint')) {
    return { icon: <FileCode2 size={18} aria-hidden="true" />, bg: '#261524', fg: '#f472b6' };
  }
  if (k.includes('slack') || k.includes('sentry')) {
    return { icon: <Wrench size={18} aria-hidden="true" />, bg: '#2a1623', fg: '#f472b6' };
  }
  return { icon: <Puzzle size={18} aria-hidden="true" />, bg: '#1a1d26', fg: '#cbd5e1' };
}
