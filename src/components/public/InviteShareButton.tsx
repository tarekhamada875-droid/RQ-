/**
 * PR K — invite-share button (issue #1080).
 *
 * Drop-in button for the garage dashboard and admin panel. Builds an
 * invite link tagged with the sender's garageId (or untagged when the
 * admin shares their own — `garageId` null) and opens WhatsApp with a
 * pre-filled Arabic invitation message.
 *
 * URL format: `<origin>/#/invite?ref=<garageId>`. The hash-router in
 * useGarageApp.ts already understands `#/invite`-style hashes, so the
 * link drops the visitor straight onto InviteLanding.
 */

import React, { useCallback } from 'react';
import { Share2 } from 'lucide-react';

export interface InviteShareButtonProps {
  /** Sender garage ID for ref attribution; null/undefined = admin's own link. */
  garageId?: string | null;
  /** Optional extra Tailwind classes for the button. */
  className?: string;
  /** Visual variant — defaults to a compact ghost button suitable for headers. */
  variant?: 'ghost' | 'solid';
}

function buildInviteUrl(garageId: string | null | undefined): string {
  if (typeof window === 'undefined') return '';
  const origin = window.location.origin;
  return garageId
    ? `${origin}/#/invite?ref=${encodeURIComponent(garageId)}`
    : `${origin}/#/invite`;
}

function buildShareMessage(garageId: string | null | undefined): string {
  const url = buildInviteUrl(garageId);
  return `جراجك محتاج نظام إدارة؟ جرب تطبيقنا! انضم من هنا:\n${url}`;
}

export const InviteShareButton: React.FC<InviteShareButtonProps> = ({
  garageId,
  className = '',
  variant = 'ghost',
}) => {
  const handleClick = useCallback(() => {
    if (typeof window === 'undefined') return;
    const message = buildShareMessage(garageId ?? null);
    const waUrl = `https://wa.me/?text=${encodeURIComponent(message)}`;
    window.open(waUrl, '_blank', 'noopener,noreferrer');
  }, [garageId]);

  const baseClasses =
    'inline-flex items-center justify-center gap-2 rounded-xl font-bold text-sm sm:text-base outline-none select-none';
  const variantClasses =
    variant === 'solid'
      ? 'bg-amber-500 hover:bg-amber-600 text-white px-4 py-2.5 shadow-sm'
      : 'bg-amber-500/10 dark:bg-amber-500/15 hover:bg-amber-500/20 dark:hover:bg-amber-500/25 text-amber-600 dark:text-amber-400 px-3 py-2 border border-amber-500/30';

  return (
    <button
      type="button"
      onClick={handleClick}
      aria-label="دعوة صاحب جراج"
      className={`${baseClasses} ${variantClasses} ${className}`.trim()}
    >
      <Share2 className="w-4 h-4" />
      <span>دعوة صاحب جراج</span>
    </button>
  );
};

export default InviteShareButton;
