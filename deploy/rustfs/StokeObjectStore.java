package stoke.objects;

import ca.uhn.fhir.jpa.binary.api.StoredDetails;
import ca.uhn.fhir.jpa.binary.svc.BaseBinaryStorageSvcImpl;
import ca.uhn.fhir.rest.api.server.RequestDetails;
import org.hl7.fhir.instance.model.api.IIdType;
import org.springframework.context.annotation.Primary;
import org.springframework.stereotype.Component;
import software.amazon.awssdk.auth.credentials.AwsBasicCredentials;
import software.amazon.awssdk.auth.signer.Aws4Signer;
import software.amazon.awssdk.auth.signer.params.Aws4SignerParams;
import software.amazon.awssdk.http.SdkHttpFullRequest;
import software.amazon.awssdk.http.SdkHttpMethod;
import software.amazon.awssdk.regions.Region;
import java.io.*;
import java.net.URI;
import java.net.http.*;
import java.time.Duration;
import java.util.Date;

// Isolated RustFS experiment. Only the lab network and bucket are addressable.
// HAPI owns object IDs, resource metadata, indexing and rehydration.
@Component
@Primary
public class StokeObjectStore extends BaseBinaryStorageSvcImpl {
    private final HttpClient client = HttpClient.newBuilder()
        .version(HttpClient.Version.HTTP_1_1).connectTimeout(Duration.ofSeconds(5)).build();
    private final Aws4SignerParams signing = Aws4SignerParams.builder()
        .awsCredentials(AwsBasicCredentials.create(System.getenv("LAB_KEY"), System.getenv("LAB_SECRET")))
        .signingName("s3").signingRegion(Region.US_EAST_1).build();

    public StokeObjectStore() {
        setMinimumBinarySize(1);
        setMaximumBinarySize(5242880);
    }

    @Override public boolean isValidBinaryContentId(String id) {
        return id != null && id.matches("[A-Za-z0-9]{100}");
    }

    private HttpResponse<byte[]> request(String method, IIdType owner, String id,
                                         byte[] bytes, StoredDetails meta) throws IOException {
        String key = owner.getResourceType() + "/" + owner.getIdPart();
        if (!key.matches("[A-Za-z]+/[A-Za-z0-9.-]{1,64}") || !isValidBinaryContentId(id))
            throw new IOException("Invalid lab object identity");
        URI uri = URI.create("http://rustfs:9000/stoke/" + key.replace('/', '_') + "_" + id);
        var req = SdkHttpFullRequest.builder().uri(uri).method(SdkHttpMethod.valueOf(method));
        req.putHeader("x-amz-content-sha256", "required");
        if (meta != null) {
            req.putHeader("x-amz-meta-hash", meta.getHash());
            req.putHeader("x-amz-meta-published", Long.toString(meta.getPublished().getTime()));
            req.putHeader("Content-Type", meta.getContentType());
            req.contentStreamProvider(() -> new ByteArrayInputStream(bytes));
        }
        var signed = Aws4Signer.create().sign(req.build(), signing);
        var http = HttpRequest.newBuilder(uri).timeout(Duration.ofSeconds(20))
            .method(method, bytes == null ? HttpRequest.BodyPublishers.noBody() : HttpRequest.BodyPublishers.ofByteArray(bytes));
        signed.headers().forEach((name, values) -> {
            if (!name.equalsIgnoreCase("Host") && !name.equalsIgnoreCase("Content-Length"))
                values.forEach(v -> http.header(name, v));
        });
        try {
            var result = client.send(http.build(), HttpResponse.BodyHandlers.ofByteArray());
            int status = result.statusCode();
            if (status == 404 && (method.equals("GET") || method.equals("HEAD"))) return null;
            if (status / 100 != 2) {
                var code = java.util.regex.Pattern.compile("<Code>([a-zA-Z]+)</Code>").matcher(new String(result.body()));
                throw new IOException("RustFS " + method + " HTTP " + status + (code.find() ? " " + code.group(1) : ""));
            }
            return result;
        } catch (InterruptedException ex) {
            Thread.currentThread().interrupt();
            throw new IOException(ex);
        }
    }

    @Override public StoredDetails storeBinaryContent(IIdType owner, String id, String mime,
            InputStream stream, RequestDetails request) throws IOException {
        var hashing = createHashingInputStream(stream);
        byte[] bytes = hashing.readNBytes((int)getMaximumBinarySize() + 1);
        if (bytes.length > getMaximumBinarySize()) throw new IOException("Lab upload too large");
        String key = provideIdForNewBinaryContent(id, bytes, request, mime);
        var meta = new StoredDetails(key, bytes.length, mime, hashing, new Date());
        request("PUT", owner, key, bytes, meta);
        return meta;
    }

    @Override public StoredDetails fetchBinaryContentDetails(IIdType owner, String id) throws IOException {
        var result = request("HEAD", owner, id, null, null);
        if (result == null) return null;
        var h = result.headers();
        return new StoredDetails().setBinaryContentId(id)
            .setBytes(h.firstValueAsLong("Content-Length").orElseThrow())
            .setHash(h.firstValue("x-amz-meta-hash").orElseThrow())
            .setPublished(new Date(h.firstValueAsLong("x-amz-meta-published").orElseThrow()))
            .setContentType(h.firstValue("Content-Type").orElseThrow());
    }

    @Override public byte[] fetchBinaryContent(IIdType owner, String id) throws IOException {
        var result = request("GET", owner, id, null, null);
        return result == null ? null : result.body();
    }

    @Override public boolean writeBinaryContent(IIdType owner, String id, OutputStream out) throws IOException {
        var data = fetchBinaryContent(owner, id);
        if (data == null) return false;
        out.write(data);
        return true;
    }

    @Override public void expungeBinaryContent(IIdType owner, String id) {
        try { request("DELETE", owner, id, null, null); }
        catch (IOException ex) { throw new UncheckedIOException(ex); }
    }
}
