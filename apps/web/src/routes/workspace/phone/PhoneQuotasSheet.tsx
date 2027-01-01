import { useState } from 'react';

import type { AgentHarness } from '@isagi/shared/contracts';

import { BottomSheet } from '../../../components/phone/index.js';
import { useQuotasView } from '../../../components/quota-view.js';
import { QuotaLoadingTapes, QuotaPanel } from '../../../components/QuotaPanel.js';
import { phoneShellCopy, quotasCopy } from '../../../copy/index.js';

/** Account quotas, the first harness open, as the desktop popover shows them. */
export function PhoneQuotasSheet({
  open,
  onClose,
}: {
  readonly open: boolean;
  readonly onClose: () => void;
}) {
  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title={quotasCopy.popoverTitle}
      aside={quotasCopy.popoverAside}
    >
      <Quotas />
    </BottomSheet>
  );
}

function Quotas() {
  const { views, now, refresh } = useQuotasView();
  const [chosen, setChosen] = useState<AgentHarness | null>(null);
  if (views === 'loading') {
    return (
      <div className="px-4 py-5">
        <QuotaLoadingTapes label={quotasCopy.loadingAll} />
      </div>
    );
  }
  if (views.length === 0) {
    return <p className="px-4 py-5 text-[13.5px] text-fg-subtle">{phoneShellCopy.quotasEmpty}</p>;
  }
  return (
    <div className="p-2.5 [&_.q-row]:min-h-11">
      <QuotaPanel
        views={views}
        now={now}
        opened={chosen ?? views[0]?.harness ?? null}
        onSelect={setChosen}
        onRefresh={refresh}
        showHeader={false}
      />
    </div>
  );
}
