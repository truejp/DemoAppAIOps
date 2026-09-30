FROM registry.access.redhat.com/ubi9/python-312:latest

WORKDIR /opt/app-root/src
COPY --chown=1001:0 requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY --chown=1001:0 app.py .

ENV PORT=8080 PYTHONUNBUFFERED=1
EXPOSE 8080
USER 1001
CMD ["python", "app.py"]
