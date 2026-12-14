package spike;

import ca.uhn.fhir.interceptor.api.Hook;
import ca.uhn.fhir.interceptor.api.Interceptor;
import ca.uhn.fhir.interceptor.api.Pointcut;
import ca.uhn.fhir.interceptor.model.RequestPartitionId;
import ca.uhn.fhir.rest.api.server.RequestDetails;
import ca.uhn.fhir.rest.api.server.SystemRequestDetails;
import ca.uhn.fhir.rest.server.exceptions.ForbiddenOperationException;

// Only for isolated fixtures. The test driver stands in for Bun on a private network.
@Interceptor
public class SpikeScope {
  private String scope(RequestDetails req) {
    String value = req.getHeader("X-Spike-Identity");
    if (value == null && req instanceof SystemRequestDetails) return "public";
    if (value == null) throw new ForbiddenOperationException("No fixture identity");
    return value;
  }
  @Hook(Pointcut.STORAGE_PARTITION_IDENTIFY_CREATE)
  public RequestPartitionId create(RequestDetails req) {
    return switch (scope(req)) {
      case "public" -> RequestPartitionId.fromPartitionId(null);
      case "admin" -> RequestPartitionId.fromPartitionId(2);
      case "ops" -> RequestPartitionId.fromPartitionId(3);
      default -> throw new ForbiddenOperationException("No fixture write scope");
    };
  }
  @Hook(Pointcut.STORAGE_PARTITION_IDENTIFY_READ)
  public RequestPartitionId read(RequestDetails req) {
    return switch (scope(req)) {
      case "public" -> RequestPartitionId.fromPartitionId(null);
      case "admin" -> RequestPartitionId.fromPartitionIds(null, 2);
      case "ops" -> RequestPartitionId.fromPartitionIds(null, 3);
      case "both" -> RequestPartitionId.fromPartitionIds(null, 2, 3);
      default -> throw new ForbiddenOperationException("Unknown fixture identity");
    };
  }
}
