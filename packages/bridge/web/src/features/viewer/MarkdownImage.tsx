// ============================================================================
// MarkdownImage — Streamdown `img` override.
//
// Remote/data images render directly. A relative image inside a Markdown file
// resolves against that file and is fetched from the same snapshot state
// through the daemon's bounded base64 read; a missing, unsupported, or
// oversized file shows the image's alt text instead of a broken glyph.
// ============================================================================

import { memo, useEffect, useMemo, useState } from "react";
import type { ExtraProps } from "streamdown";
import { markdownImageTargets } from "../../infra/lib/markdown.ts";
import { readImageRpc } from "../../infra/net/index.ts";
import styles from "./MarkdownImage.module.css";
import { useMarkdownSource } from "./markdownSource.ts";

type LoadResult = { key: string; url: string | null };

export const MarkdownImage = memo(function MarkdownImage({
	src,
	alt,
	className,
	node: _node,
	...rest
}: React.ImgHTMLAttributes<HTMLImageElement> & ExtraProps) {
	const source = useMarkdownSource();
	const target = useMemo(
		() => markdownImageTargets(src ?? "", source?.path ?? null, source?.root),
		[src, source?.path, source?.root],
	);
	const localPaths = target?.kind === "file" ? target.paths : null;
	const state = source?.state;
	const key = localPaths !== null && state !== undefined ? `${state}\u0000${localPaths.join("\u0000")}` : null;
	const [loaded, setLoaded] = useState<LoadResult | null>(null);
	const [brokenSrc, setBrokenSrc] = useState<string | null>(null);

	useEffect(() => {
		if (key === null || localPaths === null || state === undefined) return;
		let cancelled = false;
		void (async () => {
			for (const path of localPaths) {
				const image = await readImageRpc(path, state);
				if (cancelled) return;
				if (image !== null) {
					setLoaded({ key, url: image.dataUrl });
					return;
				}
			}
			if (!cancelled) setLoaded({ key, url: null });
		})();
		return () => {
			cancelled = true;
		};
	}, [key, localPaths, state]);

	const unresolved =
		target?.kind === "file"
			? loaded === null || loaded.key !== key
				? "loading"
				: loaded.url === null
					? "failed"
					: "ready"
			: target === null
				? "failed"
				: "ready";
	const resolvedSrc =
		target === null
			? null
			: target.kind === "url"
				? target.url
				: unresolved === "ready"
					? (loaded?.url ?? null)
					: null;

	if (unresolved === "loading") {
		return <span className={styles.fallback}>{alt || "Loading image…"}</span>;
	}
	if (resolvedSrc === null || brokenSrc === resolvedSrc) {
		return <span className={styles.fallback}>{alt || "Image not available"}</span>;
	}
	return (
		<img
			{...rest}
			src={resolvedSrc}
			alt={alt}
			className={`${styles.image}${className ? ` ${className}` : ""}`}
			onError={() => setBrokenSrc(resolvedSrc)}
		/>
	);
});
