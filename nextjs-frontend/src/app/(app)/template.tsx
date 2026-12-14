import React from "react";

/**
 * Re-mounted on every navigation (unlike the layout), so the page-enter
 * animation still plays each time a page opens.
 *
 * Every page sits in one centred column (max 72rem) so content lines up
 * the same way on every screen, with no empty band on the right.
 */
export default function AppTemplate({ children }: { children: React.ReactNode }) {
  return (
    <main className="ml-60 flex-1 min-w-0 px-6 py-8 lg:px-10 lg:py-10 page-enter">
      <div className="mx-auto w-full max-w-6xl">{children}</div>
    </main>
  );
}
