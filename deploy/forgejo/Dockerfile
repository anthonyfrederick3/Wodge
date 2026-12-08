FROM codeberg.org/forgejo/forgejo:15-rootless
USER root
RUN install -d -o 1000 -g 1000 -m 0755 /run/wodge-forge
COPY start.sh footer.tmpl wodge-theme.js /opt/wodge-forgejo/
USER 1000:1000
