<?php

namespace App\Services\LiveClass;

/** A Tala call for a live class that the teacher should be told about, with the HTTP status to answer with. */
class LiveClassAssistantException extends \RuntimeException
{
    public function __construct(string $message, public readonly int $status = 502)
    {
        parent::__construct($message);
    }
}
