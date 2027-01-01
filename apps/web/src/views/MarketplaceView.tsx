import { useTranslation } from "react-i18next";

import { EmptyState } from "@fieldstack/controls";

export function MarketplaceView() {
  const { t } = useTranslation();
  return (
    <section className="panel" aria-labelledby="marketplace-title">
      <EmptyState
        icon="blocks"
        title={t("marketplace.title")}
        description={t("marketplace.comingSoon")}
      />
    </section>
  );
}
