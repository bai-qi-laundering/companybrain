FROM node:24-alpine
RUN apk add --no-cache python3 py3-pip \
 && pip3 install --break-system-packages --no-cache-dir openpyxl xlrd
WORKDIR /app
COPY backend/package*.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY backend/*.mjs ./
COPY backend/hr-excel ./hr-excel
COPY backend/finance-excel ./finance-excel
COPY scripts/migrate-hr.mjs ./migrate-hr.mjs
COPY scripts/hr-batch-ocr.mjs ./hr-batch-ocr.mjs
COPY scripts/purge-recruitment.mjs ./purge-recruitment.mjs
COPY scripts/finance-excel-receipts.mjs ./finance-excel-receipts.mjs
COPY scripts/import-quotations.mjs ./import-quotations.mjs
COPY index.html ./public/index.html
COPY public/hr-app.js public/hr.css public/finance-app.js public/inbox-app.js public/repairs-app.js public/quotation-app.js public/quotation.css public/quotation-assets.js public/html2canvas.min.js public/jspdf.umd.min.js ./public/
USER node
EXPOSE 8788
CMD ["node", "server.mjs"]
