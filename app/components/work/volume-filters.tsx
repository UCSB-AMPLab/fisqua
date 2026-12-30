/**
 * Work — the filters over the table of volumes
 *
 * This component is the form above the table of volumes: text in the
 * title or the code, the project (on the volume board only; a project's
 * Overview is about one), the module that holds something for the
 * volume, and whether it has open tasks. It sends a GET, so a filtered
 * table has an address; choosing an option sends it at once, and the
 * text is sent with Enter or the button. A new filter starts at the
 * first page.
 *
 * @version v0.12.0
 */
import { Form, useSubmit } from "react-router";
import { useTranslation } from "react-i18next";
import { BOARD_MODULES, type BoardFilter } from "../../lib/volume-board";

const FIELD = "rounded-md border border-stone-300 bg-white py-1 font-sans text-sm text-stone-800 focus:border-indigo focus:ring-indigo";
const LABEL = "flex items-center gap-1.5 font-sans text-sm text-stone-600";

export function VolumeFilters({ filter, projects }: { filter: BoardFilter; projects: ReadonlyArray<{ id: string; name: string }> | null }) {
  const { t } = useTranslation("volume_board");
  const submit = useSubmit();
  return (
    // Keyed on the filter in the address, so going back shows the fields as they were.
    <Form method="get" key={JSON.stringify(filter)} className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <label className={LABEL}>
        {t("filter.text")}
        <input type="search" name="q" defaultValue={filter.q} maxLength={200} className={`${FIELD} w-56 px-2`} />
      </label>
      {projects && (
        <label className={LABEL}>
          {t("filter.project")}
          <select name="project" defaultValue={filter.project} className={`${FIELD} pl-2 pr-7`} onChange={(e) => submit(e.currentTarget.form)}>
            <option value="">{t("filter.all_projects")}</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
      )}
      <label className={LABEL}>
        {t("filter.held")}
        <select name="held" defaultValue={filter.held} className={`${FIELD} pl-2 pr-7`} onChange={(e) => submit(e.currentTarget.form)}>
          <option value="">{t("filter.any_module")}</option>
          {BOARD_MODULES.map((m) => (
            <option key={m} value={m}>
              {t(`column.${m === "pipeline" ? "processing" : m}`)}
            </option>
          ))}
        </select>
      </label>
      <label className="flex items-center gap-2 font-sans text-sm text-stone-700">
        <input
          type="checkbox"
          name="tasks"
          value="1"
          defaultChecked={filter.tasks}
          onChange={(e) => submit(e.currentTarget.form)}
          className="h-4 w-4 rounded border-stone-300 text-indigo focus:ring-indigo"
        />
        {t("filter.tasks")}
      </label>
      <button type="submit" className="rounded-lg border border-stone-300 bg-white px-3 py-1 font-sans text-sm font-semibold text-indigo hover:bg-stone-50">
        {t("filter.apply")}
      </button>
    </Form>
  );
}

// @version v0.12.0
