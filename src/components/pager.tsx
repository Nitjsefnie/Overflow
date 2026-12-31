import Link from "next/link";
import type { PageQuery } from "@/lib/page-query";

type PagerProps = {
  label: string;
  path: string;
  page: number;
  pageSize: number;
  rowCount: number;
  queryState?: PageQuery;
};

export function Pager({ label, path, page, pageSize, rowCount, queryState = {} }: PagerProps) {
  const hasPrevious = page > 1;
  // A full page means a next one may exist.
  const hasNext = rowCount === pageSize;
  if (!hasPrevious && !hasNext) return null;
  return (
    <nav aria-label={label}>
      {hasPrevious ? <Link className="text-link" href={pageHref(path, queryState, page - 1)}>Previous page</Link> : null}
      {hasNext ? <Link className="text-link" href={pageHref(path, queryState, page + 1)}>Next page</Link> : null}
    </nav>
  );
}

/** The reader's other query parameters ride along unchanged. */
function pageHref(path: string, queryState: PageQuery, page: number): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(queryState)) {
    if (typeof value === "string") {
      params.set(key, value);
    }
  }
  if (page > 1) {
    params.set("page", String(page));
  } else {
    params.delete("page");
  }
  const queryString = params.toString();
  return queryString.length > 0 ? `${path}?${queryString}` : path;
}
