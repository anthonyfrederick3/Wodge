# Throwaway Synapse for Railway. Build context is THIS directory
# (deploy/railway/synapse/). Runs as root so it can write the mounted /data
# volume without a privilege-drop dance — acceptable for a test instance only.
FROM matrixdotorg/synapse:latest

USER root

COPY homeserver.yaml.template /conf/homeserver.yaml.template
COPY log.config              /conf/log.config
COPY entrypoint.sh           /conf/entrypoint.sh
RUN chmod +x /conf/entrypoint.sh

EXPOSE 8008
ENTRYPOINT ["/conf/entrypoint.sh"]
