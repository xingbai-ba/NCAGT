import { defineConfig } from 'vite'
export default defineConfig({
  build: {
    rollupOptions: { output: { manualChunks: { canvas: ['@xyflow/react'], schema: ['zod'] } } },
  },
})
