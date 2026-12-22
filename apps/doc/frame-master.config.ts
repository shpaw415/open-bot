import type { FrameMasterConfig } from "frame-master/server/types"
import ApplyReact from "frame-master-plugin-apply-react/plugin"
import mdxLoader from "frame-master-plugin-mdx-to-js-loader"
import ReactToHtml from "frame-master-plugin-react-to-html"
import TailwindPlugin from "frame-master-plugin-tailwind"
import rehypePrettyCode from "rehype-pretty-code"
import rehypeSlug from "rehype-slug"
import remarkGfm from "remark-gfm"
import { repositoryGuides } from "./src/build/repository-guides"

export default {
  HTTPServer: {
    port: 3001,
  },
  plugins: [
    ReactToHtml({
      shellPath: "src/shell.tsx",
      srcDir: "src/pages",
      entrypointExtensions: [".tsx", ".mdx"],
    }),
    ApplyReact({
      clientShellPath: "src/client-wrapper.tsx",
      route: "src/pages",
      style: "nextjs",
      entrypointExtensions: [".tsx", ".mdx"],
    }),
    mdxLoader({
      mdxOptions: {
        remarkPlugins: [remarkGfm, repositoryGuides],
        rehypePlugins: [
          rehypeSlug,
          [
            rehypePrettyCode,
            {
              theme: {
                dark: "one-dark-pro",
                light: "github-light",
              },
              keepBackground: false,
            },
          ],
        ],
      },
    }),
    TailwindPlugin({
      inputFile: "static/tailwind.css",
      outputFile: "static/style.css",
    }),
    {
      name: "static-assets",
      version: "1.0.0",
      build: {
        buildConfig: {
          // Nested guide URLs must load the same assets as the homepage.
          publicPath: "/",
          naming: {
            asset: "[dir]/[name].[ext]",
          },
        },
      },
    },
  ],
} satisfies FrameMasterConfig
