import React from "react";
import { Helmet } from "react-helmet-async";
import { useI18n } from "@/lib/i18n";
import { PayoutsTab } from "@/pages/creator/PayoutsTab";

export default function CreatorPayouts() {
  const { creator: t } = useI18n();

  return (
    <>
      <Helmet>
        <title>Payouts — Creator Studio — PNPtv!</title>
      </Helmet>
      <div className="p-4 lg:p-6">
        <PayoutsTab t={t} />
      </div>
    </>
  );
}
