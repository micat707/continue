import React from "react";

interface LazyMessageItemProps {
  id?: string;
  /** Kept for call-site compatibility; all messages now mount immediately. */
  alwaysRender?: boolean;
  minHeight?: string;
  children: React.ReactNode;
}

/**
 * Message wrapper.
 *
 * Kiro renders the full chat transcript when a session view mounts. The
 * previous IntersectionObserver placeholder version made tab switches visually
 * jump from blank placeholder boxes to the real message content, so messages
 * are now mounted synchronously.
 */
export const LazyMessageItem: React.FC<LazyMessageItemProps> = ({
  id,
  minHeight,
  children,
}) => {
  return (
    <div id={id} className="kiro-lazy-message" style={{ minHeight }}>
      {children}
    </div>
  );
};

export default LazyMessageItem;
