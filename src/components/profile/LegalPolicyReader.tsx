import type { ReactNode } from 'react';
import { Book, ChevronRight, Copyright, FileText } from 'lucide-react';
import {
  LEGAL_POLICY_LIST,
  LEGAL_POLICIES,
  type LegalBlock,
  type LegalPolicyId,
} from '../../shared/legalPolicies';
import { TellTvLogo } from '../TellTvLogo';

const LINK_OR_EMAIL_REGEX = /(https:\/\/[^\s]+|[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/g;

function renderRichText(text: string): ReactNode {
  const parts = text.split(LINK_OR_EMAIL_REGEX);
  if (parts.length === 1) return text;
  return parts.map((part, idx) => {
    if (part.startsWith('https://')) {
      return (
        <a
          key={`${idx}-${part}`}
          href={part}
          target="_blank"
          rel="noopener noreferrer"
          className="text-zinc-200 underline underline-offset-2 decoration-zinc-500 hover:text-white hover:decoration-white break-all"
        >
          {part}
        </a>
      );
    }
    if (/^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(part)) {
      return (
        <a
          key={`${idx}-${part}`}
          href={`mailto:${part}`}
          className="text-zinc-200 underline underline-offset-2 decoration-zinc-500 hover:text-white hover:decoration-white break-all"
        >
          {part}
        </a>
      );
    }
    return part;
  });
}

function getPolicyIcon(id: LegalPolicyId) {
  switch (id) {
    case 'terms':
      return Book;
    case 'privacy':
      return FileText;
    case 'intellectual_property':
      return Copyright;
  }
}

function renderBlock(block: LegalBlock, idx: number) {
  switch (block.type) {
    case 'meta':
      return (
        <div
          key={idx}
          className="space-y-0.5 border-b border-zinc-800/80 pb-3 text-[11px] text-zinc-400"
        >
          {block.lines.map((line) => (
            <p key={line}>{line}</p>
          ))}
        </div>
      );
    case 'h2':
      return (
        <h3
          key={idx}
          className="pt-4 first:pt-1 text-sm font-semibold text-white leading-snug"
        >
          {block.text}
        </h3>
      );
    case 'h3':
      return (
        <h4
          key={idx}
          className="pt-2.5 text-[13px] font-semibold text-zinc-200 leading-snug"
        >
          {block.text}
        </h4>
      );
    case 'p':
      return (
        <p key={idx} className="text-[13px] text-zinc-300 leading-relaxed">
          {renderRichText(block.text)}
        </p>
      );
    case 'ul':
      return (
        <ul
          key={idx}
          className="list-disc pl-5 space-y-1.5 text-[13px] text-zinc-300 leading-relaxed marker:text-zinc-500"
        >
          {block.items.map((item) => (
            <li key={item}>{renderRichText(item)}</li>
          ))}
        </ul>
      );
    case 'footer':
      return (
        <div
          key={idx}
          className="mt-6 pt-4 border-t border-zinc-800 text-center space-y-1.5"
        >
          <p className="text-xs font-bold tracking-[0.16em] text-white">{block.title}</p>
          <p className="text-xs text-zinc-300">{block.tagline}</p>
          <p className="text-[11px] text-zinc-500">{block.copyright}</p>
        </div>
      );
  }
}

interface LegalPoliciesMenuProps {
  acceptedVersionLabel: string;
  acceptedVersion: string;
  onSelect: (policyId: LegalPolicyId) => void;
}

export function LegalPoliciesMenu({
  acceptedVersionLabel,
  acceptedVersion,
  onSelect,
}: LegalPoliciesMenuProps) {
  return (
    <div className="space-y-4">
      <div className="rounded-2xl bg-zinc-900/60 border border-zinc-800/80 divide-y divide-zinc-800/70 overflow-hidden">
        {LEGAL_POLICY_LIST.map((policy) => {
          const Icon = getPolicyIcon(policy.id);
          return (
            <button
              key={policy.id}
              type="button"
              onClick={() => onSelect(policy.id)}
              className="w-full min-h-[56px] px-4 flex items-center gap-3.5 text-left hover:bg-zinc-800/60 active:bg-zinc-800 transition-colors"
            >
              <Icon className="w-[18px] h-[18px] text-zinc-400 shrink-0" strokeWidth={1.9} />
              <span className="flex-1 text-[15px] font-medium text-zinc-100 leading-tight">
                {policy.menuTitle}
              </span>
              <ChevronRight className="w-4 h-4 text-zinc-500 shrink-0" />
            </button>
          );
        })}
      </div>

      <div className="flex items-center justify-between gap-3 px-1 text-[11px] text-zinc-500">
        <span>
          {acceptedVersionLabel} <span className="font-mono text-zinc-400">{acceptedVersion}</span>
        </span>
      </div>
    </div>
  );
}

interface LegalPolicyDocumentViewProps {
  policyId: LegalPolicyId;
  acceptedVersion?: string;
}

export function LegalPolicyDocumentView({
  policyId,
  acceptedVersion,
}: LegalPolicyDocumentViewProps) {
  const policy = LEGAL_POLICIES[policyId];

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-3 rounded-xl bg-black border border-zinc-800 px-3.5 py-2.5">
        <TellTvLogo size="sm" variant="dark" />
        {acceptedVersion && policyId === 'terms' ? (
          <span className="text-[11px] font-mono text-zinc-400">{acceptedVersion}</span>
        ) : (
          <span className="text-[11px] text-zinc-500">{policy.lastUpdated}</span>
        )}
      </div>

      <div className="max-h-[65dvh] overflow-y-auto rounded-2xl bg-zinc-900/70 border border-zinc-800 px-4 py-4 space-y-2.5 pr-3">
        <h2 className="text-[15px] font-display font-bold text-white tracking-tight leading-snug">
          {policy.documentTitle}
        </h2>
        {policy.blocks.map((block, idx) => renderBlock(block, idx))}
      </div>
    </div>
  );
}
