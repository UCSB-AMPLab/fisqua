/**
 * Project Card
 *
 * This card renders one project on the member dashboard — name, short
 * description, and the headline counts (volumes / entries / open
 * items). It shows no role pill: Home is not project context. Clicking the card deep-links into the
 * project overview.
 *
 * @version v0.12.0
 */
import { Link } from "react-router";
import { ArrowRight } from "lucide-react";

type ProjectCardProps = {
  project: {
    id: string;
    name: string;
    description?: string | null;
  };
};

export function ProjectCard({ project }: ProjectCardProps) {

  return (
    <div className="rounded-lg border border-stone-200 bg-white p-6 transition-shadow hover:shadow-sm">
      <div className="flex items-start justify-between">
        <div className="min-w-0 flex-1">
          <h3 className="font-heading text-lg font-semibold text-stone-700">
            {project.name}
          </h3>
          {project.description && (
            <p className="mt-1 text-sm text-stone-500 line-clamp-2">
              {project.description}
            </p>
          )}
        </div>
        <Link
          to={`/projects/${project.id}`}
          className="shrink-0 rounded p-1 text-indigo hover:bg-indigo-tint"
          aria-label={project.name}
        >
          <ArrowRight className="h-5 w-5" />
        </Link>
      </div>
    </div>
  );
}

// @version v0.12.0
